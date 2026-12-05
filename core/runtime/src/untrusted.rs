//! An untrusted app: its own isolate in its own OS process (`src/bin/isolate.rs`), started and stopped by the host,
//! behind bubblewrap, with no network and nothing of the machine's to write: a machine without it runs none. It shares no
//! heap with trusted apps, and reaches the world only by asking the host over its pipe for a binding its declared
//! `permissions` name; the host refuses any other. Servers only: a phone runs no stranger's code.
//!
//! The pipe is JSON lines. Host to child: `{"load": {app, entry, files: {path: hex}}}`, `{"call": {id, function, args,
//! subject}}`, `{"kill": id}`, `{"got": {id, got}}`. Child to host: `{"loaded": error?, "described": json}`, `{"answer": {id, ok,
//! value}}`, `{"binding": {id, name, args}}`.
use crate::engine::Got;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).filter_map(|i| s.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok())).collect()
}

/// The calls waiting on its answer, by id: `None` once its process ended, which fails them and any after.
type Waiting = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Value>>>>>;

pub struct Untrusted {
    child: Child,
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
    waiting: Waiting,
    app: Arc<Mutex<String>>,
    /// What it may reach: nothing until its version's declared `permissions` are known (`permit`).
    permissions: Arc<Mutex<Arc<Vec<String>>>>,
    next: std::sync::atomic::AtomicU64,
    reader: tokio::task::JoinHandle<()>,
}

/// A binding the child asked for, done by the host if the app's permissions name it.
async fn binding(_app: &str, permissions: &[String], client: &reqwest::Client, name: &str, args: &Value) -> Got {
    if let Err(reason) = crate::bindings::check_permission(permissions, name, args) {
        return Got::Failed(reason);
    }
    match name {
        "fetch" => {
            let body = args["body"].as_str().map(|h| bytes::Bytes::from(unhex(h)));
            let r = async {
                let method = reqwest::Method::from_bytes(args["method"].as_str().unwrap_or("GET").as_bytes())
                    .map_err(|e| e.to_string())?;
                let mut req = client.request(method, args["url"].as_str().ok_or("fetch needs a url")?);
                for (k, v) in args["headers"].as_object().into_iter().flatten() {
                    req = req.header(k, v.as_str().unwrap_or_default());
                }
                if let Some(body) = body {
                    req = req.body(body);
                }
                let res = req.send().await.map_err(|e| e.to_string())?;
                let status = res.status().as_u16();
                let headers: serde_json::Map<String, Value> = res
                    .headers()
                    .iter()
                    .map(|(k, v)| (k.to_string(), Value::String(v.to_str().unwrap_or_default().into())))
                    .collect();
                let body = res.bytes().await.map_err(|e| e.to_string())?;
                Ok::<_, String>(json!({ "status": status, "headers": headers, "body": hex(&body) }))
            };
            r.await.map(Got::Value).unwrap_or_else(Got::Failed)
        }
        _ => Got::Failed(format!("no binding {name} for an untrusted app")),
    }
}

/// Where bubblewrap is on this machine.
fn bubblewrap() -> Option<&'static str> {
    ["/usr/bin/bwrap", "/bin/bwrap"].into_iter().find(|p| Path::new(p).exists())
}

/// What this machine lacks to make the wall an untrusted app runs behind, or `None` if it has what it needs.
pub fn lacks() -> Option<String> {
    if cfg!(any(target_os = "ios", target_os = "android")) {
        return Some("A phone runs no untrusted app: only a server does".into());
    }
    bubblewrap().is_none().then(|| "bubblewrap isn't installed, which runs untrusted apps' isolates here".into())
}

fn ended() -> anyhow::Error {
    anyhow::anyhow!("The untrusted app's process ended")
}

impl Untrusted {
    /// Starts `isolate` (the runtime's child binary) for one app, which may use no binding until `permit` says which.
    pub async fn start(isolate: &Path) -> anyhow::Result<Self> {
        if let Some(why) = lacks() {
            anyhow::bail!("This server can't run an untrusted app: {why}");
        }
        // Nothing of this machine's but its system's programs, libraries and certificates, read-only, and the isolate binary: none of
        // its files or environment, no network, no capabilities, its own pids and IPC, gone with its host, as One Core's
        // wall (`OneCore.Container.Bubblewrap`).
        let mut cmd = Command::new(bubblewrap().expect("checked above"));
        cmd.args(["--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL"]);
        // Its HTTP client loads the system's certificates as it starts, though what it fetches goes through this host.
        cmd.args(["--ro-bind", "/usr", "/usr", "--ro-bind-try", "/etc/ssl", "/etc/ssl", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--chdir", "/tmp"]);
        // A merged /usr's links (`/lib` is `usr/lib`), or the folders themselves where they aren't links.
        for name in ["bin", "sbin", "lib", "lib32", "lib64"] {
            let path = Path::new("/").join(name);
            match std::fs::read_link(&path) {
                Ok(target) => cmd.arg("--symlink").arg(target).arg(&path),
                Err(_) if path.is_dir() => cmd.arg("--ro-bind").arg(&path).arg(&path),
                Err(_) => continue,
            };
        }
        cmd.arg("--ro-bind").arg(isolate).arg("/isolate").args(["--", "/isolate"]);
        let mut child =
            cmd.stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).kill_on_drop(true).spawn()?;
        let stdin = Arc::new(tokio::sync::Mutex::new(child.stdin.take().expect("piped")));
        let stdout = child.stdout.take().expect("piped");
        let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
        let app: Arc<Mutex<String>> = Arc::default();
        let permissions: Arc<Mutex<Arc<Vec<String>>>> = Arc::default();
        let (w, s, a, p) = (waiting.clone(), stdin.clone(), app.clone(), permissions.clone());
        let reader = tokio::spawn(async move {
            let client = reqwest::Client::new();
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(b) = msg.get("binding").cloned() {
                    let (s, client, permissions) = (s.clone(), client.clone(), p.lock().unwrap().clone());
                    let app_name = a.lock().unwrap().clone();
                    tokio::spawn(async move {
                        let got = binding(
                            &app_name,
                            &permissions,
                            &client,
                            b["name"].as_str().unwrap_or_default(),
                            &b["args"],
                        )
                        .await;
                        let line = json!({ "got": { "id": b["id"], "got": got } }).to_string() + "\n";
                        let _ = s.lock().await.write_all(line.as_bytes()).await;
                    });
                } else if let Some(id) =
                    msg.get("answer").and_then(|a| a["id"].as_u64()).or_else(|| msg.get("loaded").map(|_| 0))
                    && let Some(tx) = w.lock().unwrap().as_mut().and_then(|w| w.remove(&id))
                {
                    let _ = tx.send(msg);
                }
            }
            *w.lock().unwrap() = None;
        });
        Ok(Self { child, stdin, waiting, app, permissions, next: 1.into(), reader })
    }

    async fn send(&self, msg: Value, id: u64) -> anyhow::Result<Value> {
        let (tx, rx) = oneshot::channel();
        self.waiting.lock().unwrap().as_mut().ok_or_else(ended)?.insert(id, tx);
        self.stdin.lock().await.write_all((msg.to_string() + "\n").as_bytes()).await?;
        rx.await.map_err(|_| ended())
    }

    /// Sets what it may reach: the bindings these `permissions` name.
    pub fn permit(&self, permissions: Vec<String>) {
        *self.permissions.lock().unwrap() = Arc::new(permissions);
    }

    /// Loads a version of the app in its process: its manifest, tools and triggers, as JSON (`Engine::describe`).
    pub async fn load(&self, app: &str, files: &BTreeMap<String, Vec<u8>>, entry: &str) -> anyhow::Result<String> {
        *self.app.lock().unwrap() = app.to_string();
        let files: serde_json::Map<String, Value> =
            files.iter().map(|(p, b)| (p.clone(), Value::String(hex(b)))).collect();
        let r = self.send(json!({ "load": { "app": app, "entry": entry, "files": files } }), 0).await?;
        match (r["loaded"].as_str(), r["described"].as_str()) {
            (Some(e), _) => anyhow::bail!("{e}"),
            (None, Some(described)) => Ok(described.to_string()),
            (None, None) => anyhow::bail!("its process loaded the app and described nothing"),
        }
    }

    /// Calls one of its queries or mutations: its id, to kill it by, and its answer.
    pub fn call(
        &self,
        function: &str,
        args: &Value,
        subject: Option<&str>,
    ) -> (u64, impl Future<Output = Result<Value, String>> + '_) {
        let id = self.next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let msg = json!({ "call": { "id": id, "function": function, "args": args, "subject": subject } });
        let answer = async move {
            let r = self.send(msg, id).await.map_err(|e| e.to_string())?;
            let a = &r["answer"];
            if a["ok"].as_bool() == Some(true) {
                Ok(a["value"].clone())
            } else {
                Err(a["value"].as_str().unwrap_or_default().to_string())
            }
        };
        (id, answer)
    }

    pub async fn kill(&self, id: u64) -> anyhow::Result<()> {
        self.stdin.lock().await.write_all((json!({ "kill": id }).to_string() + "\n").as_bytes()).await?;
        Ok(())
    }

    /// Stops its process.
    pub async fn stop(mut self) {
        self.reader.abort();
        let _ = self.child.kill().await;
    }
}
