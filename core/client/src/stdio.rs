//! An MCP server that a device runs as a program of its own, over MCP's stdio transport: the device starts it, writes
//! each JSON-RPC message to its stdin and reads each from its stdout, one a line. It's how an app's device side runs
//! beside `one` (Playwright's MCP server for Chrome), as an MCP host runs a local server. What it asks of its client
//! (roots, sampling) is refused, and what it notifies is let go: a device only calls its tools.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::oneshot;


/// The protocol version this client asks for, the newest it knows.
const PROTOCOL: &str = "2025-06-18";

/// A running MCP server's program. It's stopped when this is dropped, or with `stop`.
pub struct Server {
    child: tokio::sync::Mutex<Child>,
    stdin: Arc<tokio::sync::Mutex<ChildStdin>>,
    waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>,
    next: AtomicU64,
}

impl Server {
    /// Starts `command` and initializes it as MCP's lifecycle has it. What it writes to stderr goes to `log`, a file.
    pub async fn start(mut command: Command, log: &std::path::Path) -> Result<Self> {
        let log = std::fs::File::create(log).with_context(|| format!("couldn't write {}", log.display()))?;
        command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log).kill_on_drop(true);
        let mut child = command.spawn().context("couldn't start the MCP server")?;
        let stdin = child.stdin.take().context("no stdin")?;
        let stdout = child.stdout.take().context("no stdout")?;
        let waiting: Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>> = Default::default();
        let stdin = Arc::new(tokio::sync::Mutex::new(stdin));
        let server = Self { child: child.into(), stdin: stdin.clone(), waiting: waiting.clone(), next: AtomicU64::new(1) };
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
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (sender, answer) = oneshot::channel();
        self.waiting.lock().expect("no panics").insert(id, sender);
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

    /// Stops its program.
    pub async fn stop(&self) {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
    }
}

async fn write(stdin: &tokio::sync::Mutex<ChildStdin>, message: &Value) -> Result<()> {
    let mut line = message.to_string();
    line.push('\n');
    let mut stdin = stdin.lock().await;
    stdin.write_all(line.as_bytes()).await.context("the MCP server isn't running")?;
    stdin.flush().await.context("the MCP server isn't running")
}
