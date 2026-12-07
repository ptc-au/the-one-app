//! MCP over stdio. Servers speak MCP themselves, so each message read is passed to the server and its answer
//! written back. With `--code`, each says it's for code mode (`core/runtime/src/mcp/mod.rs`), whose `execute` and
//! `call` a server runs, as it does for an agent over the web. Each says which client asked, as the client said in
//! `initialize`, where
//! MCP's 2026-07-28 has every request say it.

use std::env;
use std::future::Future;
use std::sync::Arc;

use anyhow::Result;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use client::Client;

use crate::serving;

/// What an agent's MCP client said of itself as it began, given to the program that takes this one's place
/// (`serve`), which isn't there for it.
const SAID: &str = "ONE_MCP_CLIENT";

/// What an agent's MCP client asks as it starts, and whenever it likes, to know what's here. Each is asked in the
/// background (`_meta.background`), which doesn't wake the network's sleeping Cloudflare server, and is answered with
/// what was kept of its last answer where it isn't answered. Every agent session that started with this program as one
/// of its MCP servers asked them all, whether or not it used a tool, and woke PTC's for 5 min each time (6 Dec).
const DISCOVERY: [&str; 5] = ["initialize", "tools/list", "resources/list", "resources/templates/list", "prompts/list"];

/// What a discovery ask (`DISCOVERY`) is kept by: what changes its answer, not who asked or how it's traced.
fn kept_by(request: &Value) -> Value {
    let params = &request["params"];
    json!({"mode": params["_meta"]["mode"], "protocolVersion": params["protocolVersion"], "cursor": params["cursor"]})
}

/// Serves MCP until stdin closes, in code mode with `code`. Closing it is how a client goes, as MCP's stdio has it,
/// so what it asked that's still running is dropped then, which tells the server its caller is gone and stops a
/// script that isn't a task. What the server notifies
/// about a request while it runs is passed on ahead of its answer, as MCP's progress is, where the request asked for
/// it with a `progressToken`.
///
/// Once `newer` is done, a newer build of this program is in place, and between calls, with nothing asked running and
/// nothing read ahead, this program is that one: the agent's client holds this process for as long as it runs, as
/// hours, and it'd go on as the build it began as, with whatever that did that newer ones don't, as an old build's
/// foreground `encryption_key` every 10 min kept the network's Cloudflare server up all night (5 Dec). It keeps its
/// stdin and stdout, so its client doesn't see it go.
pub async fn serve(client: Arc<Client>, code: bool, newer: impl Future<Output = String>) -> Result<()> {
    tokio::pin!(newer);
    let mut replaced = false;
    let mut messages = BufReader::new(tokio::io::stdin()).lines();
    let (lines, mut written) = mpsc::unbounded_channel::<Vec<u8>>();
    let writing = tokio::spawn(async move {
        let mut out = tokio::io::stdout();
        while let Some(mut line) = written.recv().await {
            line.push(b'\n');
            out.write_all(&line).await?;
            out.flush().await?;
        }
        anyhow::Ok(())
    });
    let mut asks = JoinSet::new();
    // What the program this took the place of was told, which isn't told again.
    let mut said = env::var(SAID).ok().and_then(|said| serde_json::from_str(&said).ok()).unwrap_or(Value::Null);
    loop {
        while asks.try_join_next().is_some() {}
        if replaced && asks.is_empty() && messages.get_ref().buffer().is_empty() {
            break;
        }
        let message = tokio::select! {
            message = messages.next_line() => match message? {
                Some(message) => message,
                None => {
                    replaced = false;
                    break;
                }
            },
            _ = &mut newer, if !replaced => {
                replaced = true;
                continue;
            }
            _ = asks.join_next(), if !asks.is_empty() => continue,
        };
        let (client, lines) = (client.clone(), lines.clone());
        let mut request: Value = serde_json::from_str(&message).unwrap_or_default();
        if request["method"] == "initialize" {
            said = request["params"]["clientInfo"].clone();
            // An agent's MCP client goes by its own name, never one of the One App's: those say its person is on
            // their own screen (the app's window, or a browser's), which a server believes of the One App alone.
            if said["name"].as_str().is_some_and(|name| name.starts_with("one-")) {
                said["name"] = json!(format!("mcp {}", said["name"].as_str().unwrap_or_default()));
            }
        }
        // What an agent says of itself in a request is only what it said as it began, renamed as above.
        if request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"].is_object() {
            request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"] = Value::Null;
        }
        if request["method"].is_string() && said.is_object() && request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"].is_null() {
            request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"] = said.clone();
        }
        asks.spawn(async move {
            if code && request["method"].is_string() {
                request["params"]["_meta"]["mode"] = json!("code");
            }
            let method = request["method"].as_str().unwrap_or_default().to_owned();
            let discovery = DISCOVERY.contains(&method.as_str()) && request.get("id").is_some();
            // With nothing kept yet, as on a device's first start, it's asked as anything else is.
            let kept = discovery.then(|| client.cached(&method, &kept_by(&request))).flatten();
            if kept.is_some() {
                request["params"]["_meta"]["background"] = json!(true);
            }
            // What was kept is the answer, at once, with nothing waiting on a network that may be gone: HTTP's
            // stale-while-revalidate. The ask goes on behind it and keeps what the server says.
            if let Some(kept) = &kept {
                let _ = lines.send(json!({"jsonrpc": "2.0", "id": request["id"], "result": kept}).to_string().into_bytes());
            }
            let message = if request.is_object() { request.to_string() } else { message };
            let progress = !request["params"]["_meta"]["progressToken"].is_null();
            let notified = |line: &[u8]| drop(progress.then(|| lines.send(line.to_vec())));
            // The page an assistant shows an app's tool in is the edge's, as no server has it (`core/edge/mcp/mcp.ts`).
            let page = request["method"] == "resources/read" && request["params"]["uri"].as_str().is_some_and(|uri| uri.starts_with("ui://one/"));
            let asked = if page { client.ask_edge(message.as_bytes()).await } else { client.ask_notified(message.as_bytes(), notified).await };
            let answered = asked.as_deref().ok().and_then(|response| serde_json::from_slice::<Value>(response).ok()).filter(|response| response.get("result").is_some());
            let response = match (asked, kept) {
                (_, Some(kept)) => {
                    // A list that changed is told to the client, as MCP's `list_changed` has it.
                    if let Some(answered) = answered.filter(|answered| answered["result"] != kept) {
                        let _ = client.keep(&method, &kept_by(&request), &answered["result"]);
                        match method.strip_suffix("/list") {
                            Some(list) if ["tools", "resources", "prompts"].contains(&list) => {
                                json!({"jsonrpc": "2.0", "method": format!("notifications/{list}/list_changed")}).to_string().into_bytes()
                            }
                            _ => Vec::new(),
                        }
                    } else {
                        Vec::new()
                    }
                }
                (Ok(response), None) => {
                    if discovery && let Some(answered) = answered {
                        let _ = client.keep(&method, &kept_by(&request), &answered["result"]);
                    }
                    response
                }
                (Err(error), None) => refusal(&message, &error),
            };
            if !response.is_empty() {
                let _ = lines.send(response);
            }
        });
    }
    asks.shutdown().await;
    drop(lines);
    writing.await??;
    if replaced {
        // Told what the client said as it began, which only this program was.
        return Err(serving::replace(if code { &["mcp", "--code"] } else { &["mcp"] }, &[(SAID, said.to_string())]));
    }
    Ok(())
}

/// What a request that reached no server is answered with. A notification is answered with nothing.
fn refusal(message: &str, error: &anyhow::Error) -> Vec<u8> {
    match serde_json::from_str::<Value>(message).ok().and_then(|message| message.get("id").cloned()) {
        Some(id) => json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": format!("{error:#}")}})
            .to_string()
            .into_bytes(),
        None => Vec::new(),
    }
}
