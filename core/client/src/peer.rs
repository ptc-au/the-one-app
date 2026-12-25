//! Direct device-to-device transport over iroh QUIC with local mDNS discovery and our edge Relay DO.
//!
//! Listener processes (apps and daemons with `DeviceTools`) keep one `iroh::Endpoint` open bound with
//! the device key (`EndpointId == device key`) and a persisted UDP port so peers on the same Wi-Fi
//! (via mDNS or remembered LAN address) or across the internet (via our hibernatable Relay DO) can dial
//! directly with zero edge `/mcp` round trip. Short-lived caller processes (`one`, `one mcp`) lazily bind
//! an ephemeral run key attested by the device key (`one/run/1\n<run_key>`) and close cleanly on idle/exit.
//!
//! Authorization is enforced on the receiving device against an edge-signed network member & device-access
//! directory (`one/members/1\n`), pushed over `/relay/link` on connect and immediately on every access
//! change or revocation. If `/relay/link` is disconnected or unsynced (device was offline), the receiver
//! fetches a fresh signed list from `/relay/members` before answering any peer call, failing closed if the
//! edge cannot be reached.

use std::collections::{BTreeSet, HashMap};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use iroh::address_lookup::MemoryLookup;
use iroh::endpoint::{Connection, QuicTransportConfig, RelayMode, presets};
use iroh::{Endpoint, EndpointAddr, EndpointId, NetReportConfig, RelayConfig, RelayMap, RelayUrl, SecretKey};
use iroh_mdns_address_lookup::MdnsAddressLookup;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;
use tokio::task::AbortHandle;
use tokio::time::{sleep, timeout};

use crate::resolve::DeviceRoute;
use crate::status::{Status, code};
use crate::{Client, cache, signed, transport};

/// ALPN for direct device-to-device calls over iroh.
pub const PEER_ALPN: &[u8] = b"one/peer/1";

/// Domain prefix for edge-signed network member & device-access lists (`core/edge/sign-in/signed.ts`).
const MEMBERS_PREFIX: &str = "one/members/1\n";

/// Maximum frame size on a peer QUIC stream (64 MiB, large enough for screenshots and files).
const LIMIT: usize = 64 << 20;

/// Maximum time to wait for a peer QUIC connection to establish.
const DIAL_TIMEOUT: Duration = Duration::from_secs(4);

/// Maximum time to wait for the endpoint to register at our Relay DO on a cold dial with no cached LAN address.
const RELAY_ONLINE_TIMEOUT: Duration = Duration::from_secs(2);

/// Brief grace window on a newly opened relayed connection to let iroh's hole-punching upgrade to direct UDP.
const DIRECT_UPGRADE_WAIT: Duration = Duration::from_millis(300);

/// Idle timeout for a caller's outgoing peer QUIC connection with no active calls.
const CONN_IDLE: Duration = Duration::from_secs(60);

/// Idle timeout for a caller-only iroh Endpoint with no open peer connections or active calls.
const ENDPOINT_IDLE: Duration = Duration::from_secs(120);

/// Background refresh threshold for the on-disk member list on caller-only (CLI) processes without `/relay/link`.
const CALLER_MEMBERS_STALE: Duration = Duration::from_secs(300);

/// Default device execution timeout (ms) when a request does not specify `_meta.timeout`.
const DEFAULT_DEVICE_TIMEOUT_MS: u64 = 300_000;

/// File in `ONE_HOME` storing the listener's bound UDP port across restarts.
const PORT_FILE: &str = "iroh-port";

/// File in `ONE_HOME` storing the latest edge-signed `one/members/1` envelope.
const MEMBERS_FILE: &str = "members.json";

/// File in `ONE_HOME` storing recently observed direct UDP addresses per peer `EndpointId` (hint only).
const PEER_ADDRS_FILE: &str = "peer-addrs.json";

/// File in `ONE_HOME` storing dynamic `<app>\0<key>\0<value> -> <device_id>` routes (e.g. Chrome sessions).
const ROUTES_FILE: &str = "device-routes.json";

/// One active device entry inside a verified `MemberList`.
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct MemberDevice {
    pub(crate) id: String,
    pub(crate) who: String,
    pub(crate) name: String,
    pub(crate) os: String,
}

/// Edge-signed network membership & device-access directory (`one/members/1`).
#[derive(Clone, Debug, Deserialize)]
pub(crate) struct MemberList {
    pub(crate) version: u32,
    pub(crate) who: String,
    #[allow(dead_code)]
    pub(crate) stamp: String,
    #[allow(dead_code)]
    pub(crate) at: u64,
    pub(crate) owners: Vec<String>,
    pub(crate) system_apps: Vec<String>,
    pub(crate) devices: Vec<MemberDevice>,
    #[serde(default)]
    pub(crate) grants: Vec<signed::Grant>,
}

/// A verified member directory together with the edge public key that signed it.
#[derive(Clone, Debug)]
pub(crate) struct VerifiedMembers {
    pub(crate) edge: String,
    pub(crate) list: MemberList,
}

impl VerifiedMembers {
    /// Converts this verified member list into `signed::Theirs` for `Client::vouched`, with zero edge calls.
    pub(crate) fn as_theirs(&self, allow_owners: bool) -> signed::Theirs {
        let devices: BTreeSet<String> = self
            .list
            .devices
            .iter()
            .filter(|d| d.who == self.list.who || (allow_owners && self.list.owners.contains(&d.who)))
            .map(|d| d.id.clone())
            .collect();
        signed::Theirs {
            who: self.list.who.clone(),
            devices,
            edge: Some(self.edge.clone()),
            grants: self.list.grants.clone(),
            servers: None,
            x_wing: None,
        }
    }
}

/// A resolved direct device call ready to execute locally or over iroh QUIC.
pub(crate) struct DirectCall {
    pub(crate) device: String,
    pub(crate) request: Value,
    pub(crate) is_runtime_op: bool,
}

/// Per-client manager for the iroh `Endpoint`, active peer connections, and verified member directory.
pub(crate) struct PeerTransport {
    state: Mutex<Option<Arc<ActiveEndpoint>>>,
    /// Latest verified edge-signed member directory.
    members: std::sync::RwLock<Option<VerifiedMembers>>,
    /// True only while `/relay/link` is currently connected AND has pushed a verified `members` list on that socket.
    link_synced: AtomicBool,
    /// Serializes on-demand `/relay/members` refreshes so concurrent calls coalesce into one edge fetch.
    refreshing: Mutex<()>,
}

struct ActiveEndpoint {
    endpoint: Endpoint,
    memory_lookup: MemoryLookup,
    /// Relay URL configured on this endpoint, if any.
    relay: Option<String>,
    /// Run attestation when `uses_device_key` is false (`{device, attestation}`).
    run_attestation: Option<Value>,
    last_used: Arc<std::sync::Mutex<Instant>>,
    active_calls: Arc<AtomicUsize>,
    /// Outgoing connections keyed by peer `EndpointId`.
    outgoing: Mutex<HashMap<EndpointId, Arc<PeerConnection>>>,
    /// Incoming connections tracked by verified caller device key so revocations can close them immediately.
    incoming: std::sync::Mutex<Vec<(String, Connection)>>,
    accept_task: AbortHandle,
    idle_task: Option<AbortHandle>,
}

struct PeerConnection {
    connection: Connection,
    last_used: Arc<std::sync::Mutex<Instant>>,
    active_calls: Arc<AtomicUsize>,
}

struct ActiveGuard {
    endpoint_calls: Arc<AtomicUsize>,
    endpoint_last: Arc<std::sync::Mutex<Instant>>,
    conn_calls: Option<Arc<AtomicUsize>>,
    conn_last: Option<Arc<std::sync::Mutex<Instant>>>,
}

impl ActiveGuard {
    fn connection(active: &ActiveEndpoint, conn: &PeerConnection) -> Self {
        active.active_calls.fetch_add(1, Ordering::Relaxed);
        conn.active_calls.fetch_add(1, Ordering::Relaxed);
        let now = Instant::now();
        *active.last_used.lock().unwrap_or_else(|e| e.into_inner()) = now;
        *conn.last_used.lock().unwrap_or_else(|e| e.into_inner()) = now;
        Self {
            endpoint_calls: active.active_calls.clone(),
            endpoint_last: active.last_used.clone(),
            conn_calls: Some(conn.active_calls.clone()),
            conn_last: Some(conn.last_used.clone()),
        }
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        let now = Instant::now();
        *self.endpoint_last.lock().unwrap_or_else(|e| e.into_inner()) = now;
        self.endpoint_calls.fetch_sub(1, Ordering::Relaxed);
        if let Some(last) = &self.conn_last {
            *last.lock().unwrap_or_else(|e| e.into_inner()) = now;
        }
        if let Some(calls) = &self.conn_calls {
            calls.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

/// Verifies an edge-signed `one/members/1` envelope against the pinned `expected_edge` key and parses `MemberList`.
pub(crate) fn verify_members(envelope: &Value, expected_edge: &str) -> Result<VerifiedMembers> {
    let (Some(by), Some(payload), Some(signature)) = (
        envelope["by"].as_str(),
        envelope["payload"].as_str(),
        envelope["signature"].as_str(),
    ) else {
        bail!("Missing signed member list fields");
    };
    if by != expected_edge {
        bail!("Member list was not signed by this network's edge");
    }
    if !transport::verified(by, &format!("{MEMBERS_PREFIX}{payload}"), signature) {
        bail!("Member list signature is invalid");
    }
    let list: MemberList = serde_json::from_str(payload).context("Member list payload is malformed")?;
    if list.version != 1 {
        bail!("Unsupported member list version {}", list.version);
    }
    Ok(VerifiedMembers { edge: by.to_owned(), list })
}

impl PeerTransport {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(None),
            members: std::sync::RwLock::new(None),
            link_synced: AtomicBool::new(false),
            refreshing: Mutex::new(()),
        }
    }

    /// Marks `/relay/link` as disconnected so any incoming peer call refreshes the member list before answering.
    pub(crate) fn on_link_disconnected(&self) {
        self.link_synced.store(false, Ordering::Release);
    }

    /// Returns `signed::Theirs` built from the live synced member list if `/relay/link` is synced (0 edge calls).
    pub(crate) fn synced_theirs(&self) -> Option<signed::Theirs> {
        if !self.link_synced.load(Ordering::Acquire) {
            return None;
        }
        self.members
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|m| m.as_theirs(false))
    }

    /// Verifies and stores a member list pushed down `/relay/link`, persists it for CLI processes on this
    /// machine, marks the link synced, and immediately closes any peer connections for revoked devices.
    pub(crate) async fn apply_members_push(&self, client: &Client, envelope: &Value, revoked: &[String]) {
        let Some(expected_edge) = client.edge_key().await else {
            self.link_synced.store(false, Ordering::Release);
            if !revoked.is_empty() {
                self.disconnect_revoked(revoked).await;
            }
            return;
        };
        match verify_members(envelope, &expected_edge) {
            Ok(verified) => {
                self.store_verified_members(&client.home, envelope, verified.clone());
                self.link_synced.store(true, Ordering::Release);
                self.disconnect_not_in(&verified.list.devices, revoked).await;
            }
            Err(why) => {
                self.link_synced.store(false, Ordering::Release);
                client.report(json!({
                    "name": "one.client.members.invalid",
                    "error": format!("{why:#}"),
                }));
                if !revoked.is_empty() {
                    self.disconnect_revoked(revoked).await;
                }
            }
        }
    }

    /// Immediately closes any open incoming or outgoing iroh connections for the given revoked device keys.
    pub(crate) async fn disconnect_revoked(&self, revoked: &[String]) {
        if revoked.is_empty() {
            return;
        }
        let active = self.state.lock().await.clone();
        let Some(active) = active else { return };
        {
            let mut outgoing = active.outgoing.lock().await;
            for device in revoked {
                if let Ok(id) = device.parse::<EndpointId>()
                    && let Some(conn) = outgoing.remove(&id)
                {
                    conn.connection.close(1u32.into(), b"revoked");
                }
            }
        }
        let mut incoming = active.incoming.lock().unwrap_or_else(|e| e.into_inner());
        incoming.retain(|(caller, conn)| {
            if revoked.iter().any(|r| r == caller) {
                conn.close(1u32.into(), b"revoked");
                false
            } else {
                conn.close_reason().is_none()
            }
        });
    }

    /// Closes any open connections for explicitly revoked devices OR devices no longer in the active member list.
    async fn disconnect_not_in(&self, allowed: &[MemberDevice], revoked: &[String]) {
        let active = self.state.lock().await.clone();
        let Some(active) = active else { return };
        let allowed_ids: BTreeSet<&str> = allowed.iter().map(|d| d.id.as_str()).collect();
        {
            let mut outgoing = active.outgoing.lock().await;
            outgoing.retain(|id, conn| {
                let s = id.to_string();
                let keep = allowed_ids.contains(s.as_str()) && !revoked.iter().any(|r| r == &s);
                if !keep {
                    conn.connection.close(1u32.into(), b"revoked");
                }
                keep && conn.connection.close_reason().is_none()
            });
        }
        let mut incoming = active.incoming.lock().unwrap_or_else(|e| e.into_inner());
        incoming.retain(|(caller, conn)| {
            let keep = allowed_ids.contains(caller.as_str()) && !revoked.iter().any(|r| r == caller);
            if !keep {
                conn.close(1u32.into(), b"revoked");
            }
            keep && conn.close_reason().is_none()
        });
    }

    fn store_verified_members(&self, home: &Path, raw_envelope: &Value, verified: VerifiedMembers) {
        *self.members.write().unwrap_or_else(|e| e.into_inner()) = Some(verified);
        if let Ok(bytes) = serde_json::to_vec(raw_envelope) {
            let _ = cache::write(&home.join(MEMBERS_FILE), &bytes);
        }
    }

    /// Fetches a fresh signed member list from `GET /relay/members` and verifies it against the edge key.
    async fn fetch_members(&self, client: &Client) -> Result<VerifiedMembers> {
        let _guard = self.refreshing.lock().await;
        // Re-check if `/relay/link` synced while we waited for the mutex.
        if self.link_synced.load(Ordering::Acquire)
            && let Some(m) = self.members.read().unwrap_or_else(|e| e.into_inner()).clone()
        {
            return Ok(m);
        }
        // The edge admits an ask by the token it carries, which it refuses once that has ended: this is the first ask a
        // program that answers no tools makes (`renew_if_ended`).
        client.renew_if_ended().await?;
        let network = client.link().network.context("This device is not in a network")?;
        let expected_edge = client.edge_key().await.context("Network edge signing key is unavailable")?;
        let envelope = network
            .members(&client.key)
            .await
            .context("Could not refresh member list from the edge")?
            .context("This device is no longer authorized on this network")?;
        let verified = verify_members(&envelope, &expected_edge)?;
        self.store_verified_members(&client.home, &envelope, verified.clone());
        self.disconnect_not_in(&verified.list.devices, &[]).await;
        Ok(verified)
    }

    /// Returns whether `app` is on the verified edge-signed `system_apps` list.
    /// Uses the in-memory list pushed over `/relay/link` (zero network calls, works offline after connect)
    /// and fetches from `/relay/members` if none has been received yet, failing closed on error.
    pub(crate) async fn is_system_app(&self, client: &Client, app: &str) -> bool {
        if let Some(m) = self.members.read().unwrap_or_else(|e| e.into_inner()).clone() {
            return m.list.system_apps.iter().any(|a| a == app);
        }
        match self.fresh_members_for_receiver(client).await {
            Ok(m) => m.list.system_apps.iter().any(|a| a == app),
            Err(_) => false,
        }
    }

    /// Authoritative member list for a **receiving** device:
    /// - When `/relay/link` is connected and synced, returns the live pushed list in memory (0 edge calls).
    /// - Otherwise (device was offline or link hasn't synced yet), fetches a fresh signed list from the edge
    ///   before answering anything (fail closed).
    async fn fresh_members_for_receiver(&self, client: &Client) -> Result<VerifiedMembers> {
        if self.link_synced.load(Ordering::Acquire)
            && let Some(m) = self.members.read().unwrap_or_else(|e| e.into_inner()).clone()
        {
            return Ok(m);
        }
        self.fetch_members(client).await
    }

    /// Member list for **caller-side routing** (mapping device name -> `EndpointId`):
    /// uses in-memory cache, else `<ONE_HOME>/members.json` (kept fresh by the daemon/app), else fetches once.
    /// Security is always enforced by the receiver.
    pub(crate) async fn members_for_caller(&self, client: &Arc<Client>) -> Option<VerifiedMembers> {
        if let Some(m) = self.members.read().unwrap_or_else(|e| e.into_inner()).clone() {
            return Some(m);
        }
        let path = client.home.join(MEMBERS_FILE);
        if let Ok(bytes) = std::fs::read(&path)
            && let Ok(envelope) = serde_json::from_slice::<Value>(&bytes)
            && let Some(expected) = client.edge_key().await
            && let Ok(verified) = verify_members(&envelope, &expected)
        {
            *self.members.write().unwrap_or_else(|e| e.into_inner()) = Some(verified.clone());
            // On CLI-only machines (no `/relay/link`), refresh stale disk lists in the background.
            if client.tools.is_empty()
                && std::fs::metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|at| SystemTime::now().duration_since(at).ok())
                    .is_some_and(|age| age > CALLER_MEMBERS_STALE)
            {
                let bg = client.clone();
                tokio::spawn(async move {
                    let _ = bg.peer.fetch_members(&bg).await;
                });
            }
            return Some(verified);
        }
        self.fetch_members(client).await.ok()
    }

    /// Starts the always-on listener `iroh::Endpoint` for a process that hosts `DeviceTools`.
    pub(crate) async fn start_listener(&self, client: &Arc<Client>) -> Result<()> {
        if client.tools.is_empty() {
            return Ok(());
        }
        let _ = self.ensure(client).await?;
        Ok(())
    }

    /// Closes the active iroh endpoint cleanly, if one is open.
    pub(crate) async fn close(&self) {
        let active = self.state.lock().await.take();
        if let Some(active) = active {
            shutdown_active(active).await;
        }
    }

    /// Resolves whether a `tools/call` can run directly on a target device using `tools/list` metadata
    /// and the cached signed member directory, with zero edge round trips.
    pub(crate) async fn resolve_direct(
        &self,
        client: &Arc<Client>,
        tool_name: &str,
        route: &DeviceRoute,
        request: &Value,
    ) -> Option<DirectCall> {
        let arguments = request["params"]["arguments"].as_object().cloned().unwrap_or_default();
        for skip in &route.except {
            if let Some(val) = arguments.get(skip) {
                let non_empty = match val {
                    Value::Null => false,
                    Value::String(s) => !s.is_empty(),
                    Value::Array(a) => !a.is_empty(),
                    Value::Object(o) => !o.is_empty(),
                    Value::Bool(b) => *b,
                    Value::Number(_) => true,
                };
                if non_empty {
                    return None;
                }
            }
        }
        let members = self.members_for_caller(client).await?;
        if !members.list.system_apps.iter().any(|a| a == &route.app) {
            return None;
        }

        let raw_arg = route.arg.as_deref().and_then(|k| arguments.get(k)).and_then(Value::as_str);
        if route.required && raw_arg.is_none() {
            return None;
        }

        let subject = request["params"]["_meta"]["subject"].as_str();
        let is_network_owner = subject == Some("network") && members.list.owners.contains(&members.list.who);

        let target: &MemberDevice = if let (Some(_from), Some(key)) = (&route.from, &route.key) {
            let val = raw_arg?;
            let device_id = lookup_dynamic_route(&client.home, &route.app, key, val)?;
            members.list.devices.iter().find(|d| {
                d.id == device_id && (is_network_owner || d.who == members.list.who)
            })?
        } else {
            let candidates: Vec<&MemberDevice> = members
                .list
                .devices
                .iter()
                .filter(|d| is_network_owner || d.who == members.list.who)
                .filter(|d| route.os.is_empty() || route.os.iter().any(|o| o == &d.os))
                .filter(|d| match &route.export {
                    Some(Value::Object(map)) => map.contains_key(&d.os),
                    _ => true,
                })
                .collect();
            if let Some(given) = raw_arg {
                let needle = route
                    .prefix
                    .as_deref()
                    .and_then(|p| given.strip_prefix(p))
                    .unwrap_or(given);
                candidates
                    .iter()
                    .copied()
                    .find(|d| d.id == needle)
                    .or_else(|| candidates.iter().copied().find(|d| d.name.eq_ignore_ascii_case(needle)))?
            } else {
                let me = client.key();
                candidates
                    .iter()
                    .copied()
                    .find(|d| d.id == me)
                    .or_else(|| candidates.first().copied())?
            }
        };

        let orig_meta = &request["params"]["_meta"];
        let mut meta = Map::new();
        if let Some(signed) = orig_meta.get("one/signed").filter(|v| !v.is_null()) {
            meta.insert("one/signed".to_owned(), signed.clone());
        }
        if let Some(tp) = orig_meta.get("traceparent").filter(|v| v.is_string()) {
            meta.insert("traceparent".to_owned(), tp.clone());
        }
        let timeout_ms = orig_meta["timeout"].as_u64().unwrap_or(DEFAULT_DEVICE_TIMEOUT_MS);
        meta.insert("timeout".to_owned(), json!(timeout_ms));
        if let Some(sub) = orig_meta.get("subject").filter(|v| v.is_string()) {
            meta.insert("subject".to_owned(), sub.clone());
        }
        if let Some(info) = orig_meta.get("io.modelcontextprotocol/clientInfo").filter(|v| !v.is_null()) {
            meta.insert("io.modelcontextprotocol/clientInfo".to_owned(), info.clone());
        }
        meta.insert("one/tool".to_owned(), json!(tool_name));
        meta.insert("one/app".to_owned(), json!(route.app));

        if let Some(builtin) = &route.tool {
            let mut call_args = arguments;
            for (k, v) in &route.with {
                call_args.insert(k.clone(), v.clone());
            }
            let peer_req = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": builtin,
                    "arguments": call_args,
                    "_meta": meta,
                },
            });
            return Some(DirectCall { device: target.id.clone(), request: peer_req, is_runtime_op: false });
        }

        let export_name = match &route.export {
            Some(Value::String(s)) => s.as_str(),
            Some(Value::Object(map)) => map.get(&target.os)?.as_str()?,
            _ => return None,
        };
        let mut fn_args = arguments;
        for (k, v) in &route.with {
            fn_args.insert(k.clone(), v.clone());
        }
        let peer_req = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "runtime_op",
                "arguments": {
                    "args": {
                        "app": route.app,
                        "what": "function.call",
                        "args": {
                            "export": export_name,
                            "args": fn_args,
                            "code": route.code,
                        },
                    },
                },
                "_meta": meta,
            },
        });
        Some(DirectCall { device: target.id.clone(), request: peer_req, is_runtime_op: true })
    }

    /// Sends a direct peer call to `target_device` over iroh QUIC with zero edge round trips.
    /// Returns `(json_rpc_response, path)` where `path` is `"direct"` or `"relay"`.
    pub(crate) async fn call_direct(
        &self,
        client: &Arc<Client>,
        target_device: &str,
        request: Value,
    ) -> Result<(Value, &'static str)> {
        let target_id: EndpointId = target_device.parse().context("target device is not a valid endpoint id")?;
        let active = self.ensure(client).await?;
        let relay_url: Option<RelayUrl> = active
            .relay
            .as_deref()
            .or_else(|| client.address.as_deref())
            .and_then(|s| s.parse().ok());

        let conn = self.connect(&client.home, &active, target_id, relay_url).await?;
        let _guard = ActiveGuard::connection(&active, &conn);

        let mut envelope = json!({ "request": request });
        if let Some(run) = &active.run_attestation {
            envelope["run"] = run.clone();
        }
        let payload = serde_json::to_vec(&envelope)?;

        let (mut send, mut recv) = conn.connection.open_bi().await.context("failed to open peer stream")?;
        write_frame(&mut send, &payload).await.context("failed to write peer request")?;
        send.finish().context("failed to finish peer request stream")?;

        let response_bytes = read_frame(&mut recv).await.context("failed to read peer response")?;
        let response: Value = serde_json::from_slice(&response_bytes).context("peer response is not JSON")?;
        let path = selected_path(&conn.connection);
        if path == "direct" {
            remember_peer_addr(&client.home, &active.memory_lookup, target_id, &conn.connection);
        }
        Ok((response, path))
    }

    /// Returns an existing open connection to `target`, or dials a new one using mDNS, remembered LAN
    /// addresses (`MemoryLookup`), and our Relay DO simultaneously.
    async fn connect(
        &self,
        home: &Path,
        active: &Arc<ActiveEndpoint>,
        target: EndpointId,
        relay: Option<RelayUrl>,
    ) -> Result<Arc<PeerConnection>> {
        {
            let mut outgoing = active.outgoing.lock().await;
            if let Some(existing) = outgoing.get(&target) {
                if existing.connection.close_reason().is_none() {
                    return Ok(existing.clone());
                }
                outgoing.remove(&target);
            }
        }

        let cached_ips = load_peer_addrs(home, &target.to_string());
        // If we have no remembered LAN/Tailscale IP for this peer yet, wait briefly for our Relay DO
        // socket so the first cold dial has a live relay path (and then remembers the direct IP).
        if cached_ips.is_empty() && relay.is_some() && !is_relay_connected(&active.endpoint) {
            let _ = timeout(RELAY_ONLINE_TIMEOUT, active.endpoint.online()).await;
        }

        let make_addr = |ips: &[SocketAddr]| {
            let mut addr = EndpointAddr::new(target);
            if let Some(url) = &relay {
                addr = addr.with_relay_url(url.clone());
            }
            for ip in ips {
                addr = addr.with_ip_addr(*ip);
            }
            addr
        };

        let first = timeout(DIAL_TIMEOUT, active.endpoint.connect(make_addr(&cached_ips), PEER_ALPN)).await;
        let connection = match first {
            Ok(Ok(conn)) => conn,
            err if !cached_ips.is_empty() && relay.is_some() && !is_relay_connected(&active.endpoint) => {
                // Cached IP may be stale (peer switched Wi-Fi) while Relay DO was still connecting; wait and retry via relay.
                let _ = timeout(RELAY_ONLINE_TIMEOUT, active.endpoint.online()).await;
                let _ = err;
                timeout(DIAL_TIMEOUT, active.endpoint.connect(make_addr(&[]), PEER_ALPN))
                    .await
                    .context("timed out connecting to peer over iroh")?
                    .context("failed to connect to peer over iroh")?
            }
            Ok(Err(e)) => return Err(e).context("failed to connect to peer over iroh"),
            Err(_) => bail!("timed out connecting to peer over iroh"),
        };

        // If the handshake completed over our Relay DO, allow a brief window for direct hole-punch upgrade.
        if selected_path(&connection) != "direct" {
            let mut stream = connection.paths_stream();
            let _ = timeout(DIRECT_UPGRADE_WAIT, async {
                while let Some(paths) = stream.next().await {
                    if paths.iter().any(|p| p.is_selected() && !p.is_relay()) {
                        break;
                    }
                }
            })
            .await;
        }
        if selected_path(&connection) == "direct" {
            remember_peer_addr(home, &active.memory_lookup, target, &connection);
        }

        let peer = Arc::new(PeerConnection {
            connection: connection.clone(),
            last_used: Arc::new(std::sync::Mutex::new(Instant::now())),
            active_calls: Arc::new(AtomicUsize::new(0)),
        });

        let weak_conn = connection.clone();
        let last_used = peer.last_used.clone();
        let active_calls = peer.active_calls.clone();
        tokio::spawn(async move {
            while weak_conn.close_reason().is_none() {
                let elapsed = last_used.lock().unwrap_or_else(|e| e.into_inner()).elapsed();
                match CONN_IDLE.checked_sub(elapsed) {
                    Some(left) => sleep(left).await,
                    None if active_calls.load(Ordering::Relaxed) > 0 => sleep(Duration::from_secs(5)).await,
                    None => {
                        weak_conn.close(0u32.into(), b"idle");
                        break;
                    }
                }
            }
        });

        let mut outgoing = active.outgoing.lock().await;
        outgoing.insert(target, peer.clone());
        Ok(peer)
    }

    /// Binds this device's single iroh `Endpoint`, attaching mDNS local discovery, `MemoryLookup`, and our Relay DO.
    /// Listener endpoints (`!client.tools.is_empty()`) stay open; caller-only endpoints idle-close after `ENDPOINT_IDLE`.
    async fn ensure(&self, client: &Arc<Client>) -> Result<Arc<ActiveEndpoint>> {
        // The edge admits an endpoint to its relay by the token it attaches (`admits`, `core/edge/relay/forward.ts`),
        // and refuses one that has ended. It's renewed here, where a run that answers no tools attaches one, as no
        // timer does that for it (`renew_if_ended`). Where it can't be renewed, the endpoint takes the token it has:
        // only the relay refuses it, and a call that needs no relay still works.
        let _ = client.renew_if_ended().await;
        let mut guard = self.state.lock().await;
        if let Some(active) = guard.as_ref() {
            if !active.endpoint.is_closed() {
                *active.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                return Ok(active.clone());
            }
            *guard = None;
        }

        let link = client.link();
        let uses_device_key = !client.tools.is_empty();
        let (secret_key, relay_token, run_attestation) = if uses_device_key {
            let token = link.network.as_ref().map(|n| n.token.clone());
            (client.key.clone(), token, None)
        } else {
            let token = link.shown.as_ref().map(|n| n.token.clone());
            let attestation = crate::hex(
                &client
                    .key
                    .sign(format!("one/run/1\n{}", link.key.public()).as_bytes())
                    .to_bytes(),
            );
            (
                link.key.clone(),
                token,
                Some(json!({ "device": client.key.public().to_string(), "attestation": attestation })),
            )
        };

        let relay_address = link
            .network
            .as_ref()
            .map(|n| n.address.trim_end_matches('/').to_owned());

        let mut probes = NetReportConfig::minimal();
        let relay_mode = match (&relay_address, &relay_token) {
            (Some(address), Some(token)) => {
                probes.https_probes = true;
                let url: RelayUrl = address.parse().with_context(|| format!("{address} is not a valid relay URL"))?;
                RelayMode::Custom(RelayMap::from(RelayConfig::new(url, None).with_auth_token(token.clone())))
            }
            _ => RelayMode::Disabled,
        };

        let memory_lookup = MemoryLookup::new();
        seed_memory_lookup(&client.home, &memory_lookup);

        let saved_port = if uses_device_key { read_saved_port(&client.home) } else { 0 };
        let endpoint = bind_endpoint(secret_key, relay_mode.clone(), probes.clone(), memory_lookup.clone(), saved_port)
            .await
            .or_else(|err| {
                if saved_port == 0 {
                    return Err(err);
                }
                Ok(None)
            })?;
        let endpoint = match endpoint {
            Some(ep) => ep,
            None => {
                let fallback_key = if uses_device_key { client.key.clone() } else { link.key.clone() };
                bind_endpoint(fallback_key, relay_mode, probes, memory_lookup.clone(), 0)
                    .await?
                    .context("failed to bind iroh endpoint")?
            }
        };

        // Best-effort local network discovery (mDNS) so devices on the same Wi-Fi connect with zero Cloudflare traffic.
        if let Ok(mdns) = MdnsAddressLookup::builder().build(endpoint.id())
            && let Ok(lookup) = endpoint.address_lookup()
        {
            lookup.add(mdns);
        }

        if uses_device_key
            && let Some(port) = endpoint
                .bound_sockets()
                .into_iter()
                .find(SocketAddr::is_ipv4)
                .map(|s| s.port())
            && port != 0
            && port != saved_port
        {
            write_saved_port(&client.home, port);
        }

        let last_used = Arc::new(std::sync::Mutex::new(Instant::now()));
        let active_calls = Arc::new(AtomicUsize::new(0));
        let weak_client = Arc::downgrade(client);

        let accept_task = tokio::spawn(accept_loop(
            weak_client.clone(),
            endpoint.clone(),
            last_used.clone(),
            active_calls.clone(),
        ))
        .abort_handle();

        // Only caller-only processes idle-close their endpoint; listener processes stay reachable directly.
        let idle_task = (!uses_device_key).then(|| {
            let idle_client = weak_client;
            let idle_last = last_used.clone();
            let idle_calls = active_calls.clone();
            let idle_ep = endpoint.clone();
            tokio::spawn(async move {
                loop {
                    let elapsed = idle_last.lock().unwrap_or_else(|e| e.into_inner()).elapsed();
                    match ENDPOINT_IDLE.checked_sub(elapsed) {
                        Some(left) => sleep(left.max(Duration::from_secs(5))).await,
                        None if idle_calls.load(Ordering::Relaxed) > 0 => sleep(Duration::from_secs(10)).await,
                        None => {
                            let Some(client) = idle_client.upgrade() else {
                                idle_ep.close().await;
                                return;
                            };
                            let should_close = {
                                let mut state = client.peer.state.lock().await;
                                let is_same = state.as_ref().is_some_and(|a| a.endpoint.id() == idle_ep.id());
                                if !is_same {
                                    return;
                                }
                                let still_idle = idle_last.lock().unwrap_or_else(|e| e.into_inner()).elapsed() >= ENDPOINT_IDLE
                                    && idle_calls.load(Ordering::Relaxed) == 0;
                                if still_idle {
                                    let has_open = if let Some(a) = state.as_ref() {
                                        let mut out = a.outgoing.lock().await;
                                        out.retain(|_, c| c.connection.close_reason().is_none());
                                        !out.is_empty()
                                    } else {
                                        false
                                    };
                                    if !has_open { state.take() } else { None }
                                } else {
                                    None
                                }
                            };
                            if let Some(active) = should_close {
                                shutdown_active(active).await;
                                return;
                            }
                            sleep(Duration::from_secs(10)).await;
                        }
                    }
                }
            })
            .abort_handle()
        });

        let active = Arc::new(ActiveEndpoint {
            endpoint,
            memory_lookup,
            relay: relay_address,
            run_attestation,
            last_used,
            active_calls,
            outgoing: Mutex::new(HashMap::new()),
            incoming: std::sync::Mutex::new(Vec::new()),
            accept_task,
            idle_task,
        });
        *guard = Some(active.clone());
        Ok(active)
    }

    /// Registers an incoming connection so revocations can close it immediately.
    async fn track_incoming(&self, caller_device: String, conn: Connection) {
        if let Some(active) = self.state.lock().await.as_ref() {
            let mut incoming = active.incoming.lock().unwrap_or_else(|e| e.into_inner());
            incoming.retain(|(_, c)| c.close_reason().is_none());
            if !incoming.iter().any(|(d, c)| d == &caller_device && c.stable_id() == conn.stable_id()) {
                incoming.push((caller_device, conn));
            }
        }
    }
}

async fn bind_endpoint(
    secret_key: SecretKey,
    relay_mode: RelayMode,
    probes: NetReportConfig,
    memory_lookup: MemoryLookup,
    port: u16,
) -> Result<Option<Endpoint>> {
    let ep = Endpoint::builder(presets::Minimal)
        .secret_key(secret_key)
        .alpns(vec![PEER_ALPN.to_vec()])
        .address_lookup(memory_lookup)
        .transport_config(
            QuicTransportConfig::builder()
                // Android emulator drops GSO UDP batches silently; send single datagrams on Android.
                .enable_segmentation_offload(!cfg!(target_os = "android"))
                .build(),
        )
        .relay_mode(relay_mode)
        .net_report_config(probes)
        .bind_addr(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)))?
        .bind()
        .await
        .context("couldn't open iroh socket")?;
    Ok(Some(ep))
}

async fn shutdown_active(active: Arc<ActiveEndpoint>) {
    active.accept_task.abort();
    if let Some(idle) = &active.idle_task {
        idle.abort();
    }
    {
        let mut outgoing = active.outgoing.lock().await;
        for (_, conn) in outgoing.drain() {
            conn.connection.close(0u32.into(), b"closing");
        }
    }
    {
        let mut incoming = active.incoming.lock().unwrap_or_else(|e| e.into_inner());
        for (_, conn) in incoming.drain(..) {
            conn.close(0u32.into(), b"closing");
        }
    }
    active.endpoint.close().await;
}

/// Returns `"direct"` if the currently selected QUIC path is direct UDP, else `"relay"`.
pub(crate) fn selected_path(connection: &Connection) -> &'static str {
    match connection.paths().iter().find(|p| p.is_selected()) {
        Some(p) if !p.is_relay() => "direct",
        _ => "relay",
    }
}

fn is_relay_connected(endpoint: &Endpoint) -> bool {
    endpoint.addr().relay_urls().next().is_some()
}

/// Accepts incoming `PEER_ALPN` connections and dispatches each bidirectional stream.
async fn accept_loop(
    client: std::sync::Weak<Client>,
    endpoint: Endpoint,
    last_used: Arc<std::sync::Mutex<Instant>>,
    active_calls: Arc<AtomicUsize>,
) {
    while let Some(incoming) = endpoint.accept().await {
        let Some(client) = client.upgrade() else { return };
        let last_used = last_used.clone();
        let active_calls = active_calls.clone();
        tokio::spawn(async move {
            let Ok(conn) = incoming.await else { return };
            let remote_id = conn.remote_id();
            while let Ok((mut send, mut recv)) = conn.accept_bi().await {
                let client = client.clone();
                let conn = conn.clone();
                let last_used = last_used.clone();
                let active_calls = active_calls.clone();
                tokio::spawn(async move {
                    active_calls.fetch_add(1, Ordering::Relaxed);
                    *last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                    let response = handle_peer_stream(&client, &conn, remote_id, &mut recv).await;
                    if let Ok(bytes) = serde_json::to_vec(&response) {
                        let _ = write_frame(&mut send, &bytes).await;
                        let _ = send.finish();
                    }
                    *last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                    active_calls.fetch_sub(1, Ordering::Relaxed);
                });
            }
        });
    }
}

/// Verifies the caller's device identity against this device's fresh signed member directory,
/// populates the authoritative `caller` and `subject`, and executes the request locally.
async fn handle_peer_stream(
    client: &Arc<Client>,
    conn: &Connection,
    remote_id: EndpointId,
    recv: &mut iroh::endpoint::RecvStream,
) -> Value {
    let refuse = |id: Value, why: &str| {
        let status = Status::new(code::PERMISSION_DENIED, "PEER_REFUSED", why);
        json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": status.message, "data": status}})
    };
    let bytes = match read_frame(recv).await {
        Ok(bytes) => bytes,
        Err(why) => return refuse(Value::Null, &format!("Malformed peer request: {why:#}")),
    };
    let envelope: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(why) => return refuse(Value::Null, &format!("Peer request is not JSON: {why}")),
    };
    let mut request = envelope["request"].clone();
    let req_id = request["id"].clone();
    let tool_label = request["params"]["_meta"]["one/tool"]
        .as_str()
        .or_else(|| request["params"]["name"].as_str())
        .unwrap_or_default()
        .to_owned();
    let app_label = request["params"]["_meta"]["one/app"]
        .as_str()
        .or_else(|| request["params"]["arguments"]["args"]["app"].as_str())
        .unwrap_or_default()
        .to_owned();
    let traceparent = request["params"]["_meta"]["traceparent"].as_str().map(str::to_owned);

    let verified = match authorize_peer_call(client, remote_id, &envelope["run"], &mut request).await {
        Ok(v) => v,
        Err(why) => {
            client.report(json!({
                "name": "one.client.peer.refused",
                "attributes": {
                    "one.why": format!("{why:#}"),
                    "one.tool": tool_label,
                    "one.peer": remote_id.to_string().chars().take(8).collect::<String>(),
                },
            }));
            return refuse(req_id, &format!("{why:#}"));
        }
    };
    client.peer.track_incoming(verified.caller_device.clone(), conn.clone()).await;

    let began = Instant::now();
    let response = client.answer_request_with(request, Some(verified.theirs)).await;
    let path = selected_path(conn);
    let outcome = if response.get("error").is_some() || response["result"]["isError"] == true {
        "refused"
    } else {
        "ok"
    };
    let mut record = json!({
        "name": "one.peer.answered",
        "took": began.elapsed().as_secs_f64() * 1000.0,
        "attributes": {
            "one.path": path,
            "one.tool": tool_label,
            "one.app": app_label,
            "one.outcome": outcome,
            "one.peer": verified.caller_device.chars().take(8).collect::<String>(),
        },
    });
    if let Some(tp) = traceparent {
        record["traceparent"] = json!(tp);
    }
    client.report(record);
    response
}

struct AuthorizedPeer {
    caller_device: String,
    theirs: signed::Theirs,
}

/// Authorizes an incoming direct peer call using:
/// 1. Mutual TLS QUIC identity (`remote_id`, or device-signed `one/run/1` attestation for ephemeral CLI runs).
/// 2. This device's live edge-signed member list (refreshed from `/relay/members` if `/relay/link` is not synced).
/// 3. Device ownership / network owner rules and `system_apps` approval.
/// Also stamps the authoritative `caller` and `subject` into `function.call` args so the caller cannot spoof them.
async fn authorize_peer_call(
    client: &Arc<Client>,
    remote_id: EndpointId,
    run: &Value,
    request: &mut Value,
) -> Result<AuthorizedPeer> {
    let remote_hex = remote_id.to_string();
    let caller_device = if let Some(device) = run["device"].as_str() {
        let attested = run["attestation"]
            .as_str()
            .is_some_and(|sig| transport::verified(device, &format!("one/run/1\n{remote_hex}"), sig));
        if !attested {
            bail!("Peer run attestation signature is invalid");
        }
        device.to_owned()
    } else {
        remote_hex
    };

    let members = client.peer.fresh_members_for_receiver(client).await?;
    let caller_entry = members
        .list
        .devices
        .iter()
        .find(|d| d.id == caller_device)
        .context("Calling device is not an active member of this network")?;
    let caller_user = caller_entry.who.clone();

    let requested_subject = request["params"]["_meta"]["subject"].as_str();
    let subject = match requested_subject {
        Some("network") if members.list.owners.contains(&caller_user) => "network".to_owned(),
        Some(s) if s == caller_user => caller_user.clone(),
        Some(other) => bail!("Caller {caller_user} may not act for {other} on this device"),
        None => caller_user.clone(),
    };

    let same_owner = caller_user == members.list.who;
    let owner_as_network = subject == "network" && members.list.owners.contains(&caller_user);
    if !same_owner && !owner_as_network {
        bail!("Calling device does not belong to this device's user");
    }

    let name = request["params"]["name"].as_str().unwrap_or_default();
    let required_app = match name {
        "runtime_op" => {
            let what = request["params"]["arguments"]["args"]["what"].as_str().unwrap_or_default();
            if what != "function.call" {
                bail!("Only app device functions may be called directly over peer transport");
            }
            request["params"]["arguments"]["args"]["app"]
                .as_str()
                .filter(|a| !a.is_empty())
                .context("Missing target app name")?
                .to_owned()
        }
        "events_subscriptions" | "events_switch" => "settings".to_owned(),
        other => bail!("Tool {other} cannot be called directly over peer transport"),
    };
    if !members.list.system_apps.iter().any(|a| a == &required_app) {
        bail!("{required_app} runs on a device, which requires system app approval in Settings");
    }

    // Stamp authoritative caller and subject into `function.call` args so callers cannot spoof `ctx.caller`.
    if name == "runtime_op" {
        let client_name = request["params"]["_meta"]["io.modelcontextprotocol/clientInfo"]["name"]
            .as_str()
            .map(str::to_owned);
        let agent = client_name
            .as_deref()
            .is_some_and(|n| !matches!(n, "one-app" | "one-web" | "one-cli"));
        let caller_obj = json!({
            "kind": "person",
            "user": caller_user,
            "device": caller_device,
            "agent": agent,
            "client": { "name": client_name, "web": false },
        });
        if let Some(fn_call) = request["params"]["arguments"]["args"]["args"].as_object_mut() {
            fn_call.insert("subject".to_owned(), json!(subject));
            fn_call.insert("caller".to_owned(), caller_obj);
        }
    }

    // Also confirm the signed tool call itself came from the authenticated QUIC caller device.
    if let Some(signed_by) = request["params"]["_meta"]["one/signed"]["by"].as_str()
        && signed_by != caller_device
    {
        bail!("Signed tool call does not match the peer QUIC device");
    }

    let theirs = members.as_theirs(owner_as_network);
    Ok(AuthorizedPeer { caller_device, theirs })
}

/// Returns true if a peer JSON-RPC error is from a pre-upgrade peer that still expects an edge-signed
/// `one/peer-grant/1` handoff (safe to fall back to the edge during rolling upgrade). Explicit refusals
/// (`PEER_REFUSED`, `NOT_ASKED_BY_ITS_PERSON`) return false and must never fall back.
pub(crate) fn is_legacy_grant_refusal(response: &Value) -> bool {
    response.get("error").is_some_and(|error| crate::status::is(error, code::PERMISSION_DENIED, "PEER_GRANT_REFUSED"))
}

/// Records dynamic `<app>\0<key>\0<value> -> <device_id>` routes learned from tool responses (e.g. `chrome_open`).
pub(crate) fn learn_dynamic_route(home: &Path, app: &str, key: &str, value: &str, device_id: &str) {
    if value.is_empty() || device_id.len() != 64 || !device_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return;
    }
    let path = home.join(ROUTES_FILE);
    let mut map: HashMap<String, String> = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let k = format!("{app}\0{key}\0{value}");
    if map.get(&k).map(String::as_str) == Some(device_id) {
        return;
    }
    map.insert(k, device_id.to_owned());
    if map.len() > 200 {
        map.clear();
        map.insert(format!("{app}\0{key}\0{value}"), device_id.to_owned());
    }
    if let Ok(bytes) = serde_json::to_vec(&map) {
        let _ = cache::write(&path, &bytes);
    }
}

fn lookup_dynamic_route(home: &Path, app: &str, key: &str, value: &str) -> Option<String> {
    let bytes = std::fs::read(home.join(ROUTES_FILE)).ok()?;
    let map: HashMap<String, String> = serde_json::from_slice(&bytes).ok()?;
    map.get(&format!("{app}\0{key}\0{value}")).cloned()
}

fn load_peer_addrs(home: &Path, id: &str) -> Vec<SocketAddr> {
    let Ok(bytes) = std::fs::read(home.join(PEER_ADDRS_FILE)) else { return Vec::new() };
    let Ok(map) = serde_json::from_slice::<HashMap<String, Vec<String>>>(&bytes) else { return Vec::new() };
    map.get(id)
        .into_iter()
        .flatten()
        .filter_map(|s| s.parse().ok())
        .collect()
}

fn seed_memory_lookup(home: &Path, lookup: &MemoryLookup) {
    let Ok(bytes) = std::fs::read(home.join(PEER_ADDRS_FILE)) else { return };
    let Ok(map) = serde_json::from_slice::<HashMap<String, Vec<String>>>(&bytes) else { return };
    for (id_str, addrs) in map {
        let Ok(id) = id_str.parse::<EndpointId>() else { continue };
        let parsed: Vec<SocketAddr> = addrs.iter().filter_map(|s| s.parse().ok()).collect();
        if !parsed.is_empty() {
            let mut ep_addr = EndpointAddr::new(id);
            for ip in parsed {
                ep_addr = ep_addr.with_ip_addr(ip);
            }
            lookup.add_endpoint_info(ep_addr);
        }
    }
}

fn remember_peer_addr(home: &Path, lookup: &MemoryLookup, target: EndpointId, conn: &Connection) {
    let direct_addrs: Vec<SocketAddr> = conn
        .paths()
        .iter()
        .filter(|p| !p.is_relay())
        .filter_map(|p| match p.remote_addr() {
            iroh::TransportAddr::Ip(addr) => Some(*addr),
            _ => None,
        })
        .collect();
    if direct_addrs.is_empty() {
        return;
    }
    let mut ep_addr = EndpointAddr::new(target);
    for ip in &direct_addrs {
        ep_addr = ep_addr.with_ip_addr(*ip);
    }
    lookup.add_endpoint_info(ep_addr);
    let path = home.join(PEER_ADDRS_FILE);
    let mut map: HashMap<String, Vec<String>> = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let as_strings: Vec<String> = direct_addrs.iter().map(ToString::to_string).collect();
    let key = target.to_string();
    if map.get(&key) == Some(&as_strings) {
        return;
    }
    map.insert(key, as_strings);
    if let Ok(bytes) = serde_json::to_vec(&map) {
        let _ = cache::write(&path, &bytes);
    }
}

async fn write_frame(send: &mut iroh::endpoint::SendStream, bytes: &[u8]) -> Result<()> {
    let len = u32::try_from(bytes.len()).context("peer frame exceeds 4 GiB")?;
    send.write_all(&len.to_be_bytes()).await?;
    send.write_all(bytes).await?;
    Ok(())
}

async fn read_frame(recv: &mut iroh::endpoint::RecvStream) -> Result<Vec<u8>> {
    let mut header = [0u8; 4];
    recv.read_exact(&mut header).await.context("unexpected EOF reading frame length")?;
    let len = u32::from_be_bytes(header) as usize;
    if len > LIMIT {
        bail!("peer frame size {len} exceeds {LIMIT} byte limit");
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await.context("unexpected EOF reading frame body")?;
    Ok(buf)
}

fn read_saved_port(home: &Path) -> u16 {
    std::fs::read_to_string(home.join(PORT_FILE))
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(0)
}

fn write_saved_port(home: &Path, port: u16) {
    let _ = std::fs::write(home.join(PORT_FILE), port.to_string());
}

/// Converts a `DeviceTools` / `runtime_op` JSON-RPC answer from a peer into the MCP `tools/call` response shape
/// matching `core/edge/mcp/shape.ts`'s `answered()` and `front.ts`'s error formatting.
pub(crate) fn unwrap_peer_answer(request_id: Value, peer_response: Value, is_runtime_op: bool) -> Value {
    if let Some(error) = peer_response.get("error") {
        return json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "error": error,
        });
    }
    let result = &peer_response["result"];
    if !is_runtime_op {
        return json!({ "jsonrpc": "2.0", "id": request_id, "result": result });
    }
    if result["isError"] == true {
        let text = result["content"][0]["text"].as_str().unwrap_or("The device failed");
        let message = serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|parsed| parsed["message"].as_str().map(str::to_owned))
            .unwrap_or_else(|| text.to_owned());
        return json!({
            "jsonrpc": "2.0",
            "id": request_id,
            "result": { "isError": true, "content": [{ "type": "text", "text": message }] },
        });
    }
    let value = &result["structuredContent"]["value"];
    json!({ "jsonrpc": "2.0", "id": request_id, "result": format_mcp_answer(value) })
}

fn format_mcp_answer(answer: &Value) -> Value {
    if let Some(res) = answer.get("$result") {
        let structured = &res["structuredContent"];
        let mut content = vec![json!({ "type": "text", "text": structured.to_string() })];
        for image in res["images"].as_array().into_iter().flatten() {
            content.push(json!({ "type": "image", "mimeType": image["mimeType"], "data": image["data"] }));
        }
        return json!({ "content": content, "structuredContent": structured });
    }
    if let Some(file) = answer.get("$file") {
        let mime = file["mimeType"].as_str().unwrap_or("application/octet-stream");
        if let Some(link) = file["link"].as_str() {
            let name = link.split('?').next().unwrap_or(link);
            return json!({ "content": [{ "type": "resource_link", "uri": link, "name": name, "mimeType": mime }], "structuredContent": { "mimeType": mime } });
        }
        let base64 = &file["base64"];
        let size = &file["size"];
        let item = if mime.starts_with("image/") {
            json!({ "type": "image", "mimeType": mime, "data": base64 })
        } else {
            json!({ "type": "resource", "resource": { "uri": "one://file", "mimeType": mime, "blob": base64 } })
        };
        return json!({ "content": [item], "structuredContent": { "mimeType": mime, "size": size } });
    }
    if let Some(text) = answer.as_str() {
        return json!({ "content": [{ "type": "text", "text": text }] });
    }
    if let Some(obj) = answer.as_object() {
        if obj.len() == 1
            && let Some(text) = obj.get("text").and_then(Value::as_str)
        {
            return json!({ "content": [{ "type": "text", "text": text }], "structuredContent": answer });
        }
        return json!({ "content": [{ "type": "text", "text": answer.to_string() }], "structuredContent": answer });
    }
    json!({ "content": [{ "type": "text", "text": answer.to_string() }] })
}
