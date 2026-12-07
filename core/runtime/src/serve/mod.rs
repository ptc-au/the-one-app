//! Server lifecycle and notification relay (until step 6 removes servers altogether):
//! MCP requests, core tools, events, resources, tasks, and webhooks are answered on the edge.
//! This module retains `device` (QuickJS on-device runner), presence/tunnel reporting,
//! SSE change notifications (`/server/listen`), iroh `one/watch` + `ping`, and code hot-swap (`code.rs`).
#[cfg(feature = "v8")]
pub mod code;
#[cfg(feature = "v8")]
pub mod daemon;
pub mod device;
#[cfg(feature = "v8")]
pub mod iroh;
#[cfg(feature = "v8")]
pub mod listen;
#[cfg(feature = "v8")]
pub mod network;
#[cfg(feature = "v8")]
pub mod presence;
#[cfg(feature = "v8")]
pub mod servers;
#[cfg(feature = "v8")]
pub mod tunnel;
#[cfg(all(feature = "v8", target_os = "linux"))]
pub mod watchdog;

use crate::apps::Route;
#[cfg(feature = "v8")]
use crate::database::bucket::{BucketStore, Codec, List, Page, WriteStatus};
#[cfg(feature = "v8")]
use crate::mcp;
use anyhow::Result;
#[cfg(feature = "v8")]
use axum::body::{Body, Bytes};
#[cfg(feature = "v8")]
use axum::extract::State;
#[cfg(feature = "v8")]
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
#[cfg(feature = "v8")]
use axum::http::{HeaderMap, Method, StatusCode, Uri};
#[cfg(feature = "v8")]
use axum::response::{IntoResponse, Response};
use serde_json::Value;
#[cfg(feature = "v8")]
use serde_json::json;
#[cfg(feature = "v8")]
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;
#[cfg(feature = "v8")]
use std::sync::{Arc, OnceLock, RwLock, Weak};

/// Bindings that only a device provides (`one.d.ts`'s `DeviceBinding`).
pub const DEVICE_BINDINGS: [&str; 8] = ["INSPECTOR", "CHROME", "DESKTOP", "ACCESSIBILITY", "SHELL", "FILES", "MCP", "DEVICE"];

/// An app's loaded metadata for device-side function execution (`serve/device.rs`).
pub struct Served {
    pub name: String,
    pub owner: String,
    pub code: String,
    pub described: Value,
    pub routes: Vec<Route>,
    pub bindings: BTreeMap<String, Vec<String>>,
    pub folder: PathBuf,
    pub client: Option<PathBuf>,
    pub commit: String,
    pub from: Value,
    pub trusted: bool,
    pub listed: std::sync::OnceLock<Vec<Value>>,
    pub repo: tokio::sync::OnceCell<bool>,
}

impl Served {
    pub fn tools(&self) -> impl Iterator<Item = &Value> {
        self.described["tools"].as_array().into_iter().flatten()
    }

    pub fn on_device(&self, def: &Value) -> bool {
        def["placement"] == "device"
            || (self.uses(def).any(|b| DEVICE_BINDINGS.contains(&b))
                && self.uses(def).all(|b| DEVICE_BINDINGS.contains(&b) || b == "FETCH" || b == "IMAGES"))
    }

    fn uses(&self, def: &Value) -> impl Iterator<Item = &str> {
        let export = def["export"].as_str().unwrap_or_default();
        self.bindings.get(export).into_iter().flatten().map(String::as_str)
    }
}

/// Validates any cron expressions declared in `described`.
pub fn crons(app: &str, described: &Value) -> Result<()> {
    for f in described["triggers"].as_array().into_iter().flatten().filter(|t| t["kind"] == "schedule") {
        let cron = f["cron"].as_str().unwrap_or_default();
        if let Err(e) = cron.parse::<croner::Cron>() {
            anyhow::bail!(
                "{app}'s {} has the cron \"{cron}\", which isn't one: {e}",
                f["export"].as_str().unwrap_or_default()
            );
        }
    }
    Ok(())
}

/// Startup configuration for a server process.
#[cfg(feature = "v8")]
pub struct Config {
    pub work: PathBuf,
    pub origin_token: Option<String>,
    pub development: bool,
    pub owners: Vec<String>,
    pub first_owner: Option<String>,
    pub address: Option<String>,
    pub key: String,
    pub bucket: Arc<crate::database::bucket::S3Bucket>,
    pub prefix: String,
    pub outside: BTreeMap<String, String>,
    pub name: String,
    pub threads: usize,
}

/// Bucket wrapper scoping keys under `prefix` (retained for `ActorHost` lifecycle).
#[cfg(feature = "v8")]
struct Prefixed(Arc<crate::database::bucket::S3Bucket>, String);

#[cfg(feature = "v8")]
impl Prefixed {
    fn key(&self, key: &str) -> String {
        format!("{}{key}", self.1)
    }
}

#[cfg(feature = "v8")]
impl BucketStore for Prefixed {
    fn read(&self, key: &str) -> Result<Option<(Vec<u8>, String)>> {
        self.0.read(&self.key(key))
    }
    fn write_if_absent(&self, key: &str, data: &[u8]) -> Result<WriteStatus> {
        self.0.write_if_absent(&self.key(key), data)
    }
    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> Result<WriteStatus> {
        self.0.write_if_match(&self.key(key), data, etag)
    }
    fn write(&self, key: &str, data: &[u8]) -> Result<()> {
        self.0.write(&self.key(key), data)
    }
    fn page(&self, list: &List) -> Result<Page> {
        let ours = self.1.len();
        let mut page = self.0.page(&List {
            prefix: self.key(&list.prefix),
            start_after: list.start_after.as_deref().map(|k| self.key(k)),
            ..list.clone()
        })?;
        for object in &mut page.objects {
            object.key.drain(..ours);
        }
        for prefix in &mut page.prefixes {
            prefix.drain(..ours);
        }
        Ok(page)
    }
    fn remove(&self, key: &str) -> Result<()> {
        self.0.remove(&self.key(key))
    }
}

#[cfg(feature = "v8")]
pub struct Server {
    pub config: Config,
    code: RwLock<Arc<code::Code>>,
    pub rt: tokio::runtime::Handle,
    pub endpoint: OnceLock<::iroh::Endpoint>,
    pub devices: std::sync::Mutex<BTreeMap<String, iroh::Watching>>,
    pub named: std::sync::Mutex<BTreeMap<String, (String, String)>>,
    pub reached: std::sync::Mutex<std::collections::HashMap<String, Arc<client::Reached>>>,
    pub runs: std::sync::Mutex<BTreeMap<String, (Vec<String>, std::time::Instant)>>,
    pub actors: Arc<crate::actor::ActorHost>,
    known: std::sync::Mutex<servers::Known>,
    pub owners: std::sync::Mutex<BTreeMap<String, (String, std::time::Instant)>>,
    pub network_update: tokio::sync::watch::Sender<Value>,
    pub last_call: std::sync::atomic::AtomicI64,
    pub active: std::sync::Mutex<Option<(Option<String>, i64)>>,
    pub told: tokio::sync::broadcast::Sender<String>,
    pub(super) me: Arc<OnceLock<Weak<Server>>>,
}

#[cfg(feature = "v8")]
impl Server {
    pub async fn start(config: Config, code: code::Code, rt: tokio::runtime::Handle) -> Result<Arc<Server>> {
        let me: Arc<OnceLock<Weak<Server>>> = Arc::default();
        let bucket = Arc::new(Prefixed(config.bucket.clone(), config.prefix.clone()));
        let actors = Arc::new(crate::actor::ActorHost::new(
            config.key.clone(),
            config.work.join("databases"),
            bucket,
            config.origin_token.is_some(),
        ));
        let server = Arc::new(Server {
            rt,
            config,
            code: RwLock::new(Arc::new(code)),
            endpoint: OnceLock::new(),
            devices: Default::default(),
            named: Default::default(),
            reached: Default::default(),
            runs: Default::default(),
            actors,
            known: Default::default(),
            owners: Default::default(),
            network_update: tokio::sync::watch::channel(Value::Null).0,
            last_call: std::sync::atomic::AtomicI64::new(0),
            active: Default::default(),
            told: tokio::sync::broadcast::channel(listen::TOLD).0,
            me: me.clone(),
        });
        server.tell_updates();
        let _ = me.set(Arc::downgrade(&server));
        Ok(server)
    }

    pub fn build_name(&self) -> String {
        self.code().build.clone()
    }

    pub fn reopen(self: &Arc<Self>) {
        for id in self.actors.held_before() {
            let me = self.clone();
            self.rt.spawn_blocking(move || {
                if let Err(why) = me.actors.open(&id, &Codec::Plain).map_err(|e| e.to_string()) {
                    eprintln!("{}'s database for {} didn't open again: {why}", id.app, id.key);
                }
            });
        }
    }

    /// Handles internal edge-to-server notifications and health pings.
    /// All MCP methods and tool calls are answered on the edge.
    pub async fn handle(self: &Arc<Self>, message: &Value, trusted: bool) -> Option<Value> {
        let method = message["method"].as_str().unwrap_or_default();
        if method == "notifications/one/update" && trusted {
            self.network_update.send_replace(message["params"].clone());
            return None;
        }
        if method == "notifications/one/changed" && trusted {
            self.told_changed(&message["params"]);
            return None;
        }
        let id = message.get("id")?.clone();
        if method == "ping" {
            return Some(mcp::reply(&id, json!({})));
        }
        Some(mcp::error(&id, -32601, &format!("MCP method {method} is served by the edge, not this server")))
    }

    pub async fn serve(
        self: Arc<Self>,
        listener: tokio::net::TcpListener,
        stop: impl Future<Output = ()> + Send + 'static,
    ) -> Result<()> {
        eprintln!("READY http://{}", listener.local_addr()?);
        let (stopped, stopping) = tokio::sync::watch::channel(false);
        let stop = async move {
            stop.await;
            let _ = stopped.send(true);
        };
        let app = axum::Router::new()
            .fallback(Self::respond)
            .layer(axum::extract::DefaultBodyLimit::disable())
            .with_state((self, stopping));
        axum::serve(listener, app).with_graceful_shutdown(stop).await?;
        Ok(())
    }

    fn origin(&self, headers: &HeaderMap) -> bool {
        let Some(token) = &self.config.origin_token else { return false };
        let want = hex::encode(Sha256::digest(format!("one-origin\n{token}")));
        headers
            .get_all("one-origin")
            .iter()
            .any(|v| bool::from(subtle::ConstantTimeEq::ct_eq(v.as_bytes(), want.as_bytes())))
    }

    async fn respond(
        State((me, mut stopping)): State<(Arc<Self>, tokio::sync::watch::Receiver<bool>)>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        let trusted = me.origin(&headers);
        let json_response = |status: StatusCode, body: String| (status, [(CONTENT_TYPE, "application/json")], body).into_response();
        match (&method, uri.path()) {
            (&Method::POST, "/server/call" | "/mcp") => match serde_json::from_slice::<Value>(&body) {
                Ok(message) => match me.handle(&message, trusted).await {
                    Some(answer) => json_response(StatusCode::OK, answer.to_string()),
                    None => json_response(StatusCode::ACCEPTED, String::new()),
                },
                Err(e) => json_response(StatusCode::BAD_REQUEST, mcp::error(&Value::Null, -32700, &e.to_string()).to_string()),
            },
            (&Method::GET, "/server/listen") if trusted => {
                let stopped = async move {
                    let _ = stopping.wait_for(|stopped| *stopped).await;
                };
                let events = futures::StreamExt::take_until(me.events(), stopped);
                let headers = [(CONTENT_TYPE, "text/event-stream"), (CACHE_CONTROL, "no-store")];
                (headers, Body::from_stream(events)).into_response()
            }
            (&Method::GET, "/server/listen") => StatusCode::FORBIDDEN.into_response(),
            _ => json_response(StatusCode::NOT_FOUND, json!({ "error": "not found" }).to_string()),
        }
    }
}

#[cfg(feature = "v8")]
pub fn is_link(who: &str) -> bool {
    who.starts_with("links/") || who.contains("/links/")
}

#[cfg(feature = "v8")]
pub fn led(who: &str) -> Option<&str> {
    who.split_once("/links/").map(|(owner, _)| owner)
}
