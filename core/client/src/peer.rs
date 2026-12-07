//! Direct device-to-device transport over iroh QUIC, with our edge Relay DO as fallback.
//!
//! Each device opens at most one `iroh::Endpoint` on demand and closes it cleanly after an idle period
//! (`ENDPOINT_IDLE`), keeping the Relay DO hibernated when no peer traffic is active. Listener processes
//! (apps and daemons with `DeviceTools`) bind with the device key (`EndpointId == device key`) and persist
//! their UDP port across restarts so NAT mappings stay warm; short-lived caller processes (CLI) bind an
//! ephemeral run key attested by the device key so they never collide with a listener on the same machine.
//!
//! Every incoming peer call must carry an edge-signed peer grant (`one/peer-grant/1\n`) matching the
//! network's current R2 access stamp before running through `Client::answer_request` (`vouched`).

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::StreamExt;
use iroh::endpoint::{Connection, QuicTransportConfig, RelayMode, presets};
use iroh::{Endpoint, EndpointAddr, EndpointId, NetReportConfig, RelayConfig, RelayMap, RelayUrl, SecretKey};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio::task::AbortHandle;
use tokio::time::{sleep, timeout};

use crate::status::{Status, code};
use crate::{Client, auth, signed, transport};

/// ALPN for direct device-to-device calls over iroh.
pub const PEER_ALPN: &[u8] = b"one/peer/1";

/// Domain prefix for edge-signed peer grants (`apps/sign-in/edge/signed.ts`).
const PEER_GRANT: &str = "one/peer-grant/1\n";

/// Maximum frame size on a peer QUIC stream (64 MiB, large enough for screenshots and files).
const LIMIT: usize = 64 << 20;

/// Maximum time to wait for a peer QUIC connection to establish.
const DIAL_TIMEOUT: Duration = Duration::from_secs(4);

/// Maximum time to wait for the endpoint to register at our Relay DO on cold start.
const RELAY_ONLINE_TIMEOUT: Duration = Duration::from_secs(2);

/// Brief grace window on a newly opened connection to let iroh's hole-punching upgrade from relay to direct.
const DIRECT_UPGRADE_WAIT: Duration = Duration::from_millis(300);

/// Idle timeout for a peer QUIC connection with no active calls.
const CONN_IDLE: Duration = Duration::from_secs(60);

/// Idle timeout for the device's iroh Endpoint with no open peer connections or active calls.
const ENDPOINT_IDLE: Duration = Duration::from_secs(120);

/// File in `ONE_HOME` storing the listener's bound UDP port across restarts.
const PORT_FILE: &str = "iroh-port";

/// Per-client manager for the on-demand iroh `Endpoint`, active peer connections, and latest R2 access stamp.
pub(crate) struct PeerTransport {
    state: Mutex<Option<Arc<ActiveEndpoint>>>,
    /// Latest known R2 access stamp (initialized on `/relay/link` connect and pushed on revocations).
    access_stamp: std::sync::RwLock<Option<String>>,
}

struct ActiveEndpoint {
    endpoint: Endpoint,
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
    idle_task: AbortHandle,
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
    fn endpoint(active: &ActiveEndpoint) -> Self {
        active.active_calls.fetch_add(1, Ordering::Relaxed);
        *active.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
        Self {
            endpoint_calls: active.active_calls.clone(),
            endpoint_last: active.last_used.clone(),
            conn_calls: None,
            conn_last: None,
        }
    }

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

#[derive(Deserialize)]
struct PeerGrantClaims {
    caller: String,
    target: String,
    who: String,
    stamp: String,
    at: u64,
    exp: u64,
    #[allow(dead_code)]
    nonce: String,
}

impl PeerTransport {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(None),
            access_stamp: std::sync::RwLock::new(None),
        }
    }

    /// Updates the known R2 access stamp and immediately closes any open iroh connections for revoked devices.
    pub(crate) async fn invalidate_access(&self, stamp: String, revoked: &[String]) {
        *self.access_stamp.write().unwrap_or_else(|e| e.into_inner()) = Some(stamp);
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

    /// Closes the active iroh endpoint cleanly, if one is open.
    pub(crate) async fn close(&self) {
        let active = self.state.lock().await.take();
        if let Some(active) = active {
            shutdown_active(active).await;
        }
    }

    /// Ensures the on-demand iroh endpoint is open and returns its current address for peer discovery.
    pub(crate) async fn peer_addr(&self, client: &Arc<Client>) -> Result<Value> {
        let active = self.ensure(client).await?;
        let _guard = ActiveGuard::endpoint(&active);
        if active.relay.is_some() {
            let _ = timeout(RELAY_ONLINE_TIMEOUT, active.endpoint.online()).await;
        }
        let addr = active.endpoint.addr();
        let addrs: Vec<String> = addr.ip_addrs().map(|a| a.to_string()).collect();
        let relay = addr
            .relay_urls()
            .next()
            .map(|u| u.to_string())
            .or_else(|| active.relay.clone());
        Ok(json!({
            "id": addr.id.to_string(),
            "addrs": addrs,
            "relay": relay,
        }))
    }

    /// Executes a direct peer handoff returned in `_meta["one/direct"]` over iroh QUIC.
    /// Returns `(json_rpc_response, path)` where `path` is `"direct"` or `"relay"`.
    pub(crate) async fn call(&self, client: &Arc<Client>, handoff: &Value) -> Result<(Value, &'static str)> {
        let target_str = handoff["device"].as_str().context("handoff missing target device")?;
        let target_id: EndpointId = target_str.parse().context("handoff device is not a valid endpoint id")?;
        let addr_val = &handoff["addr"];
        let relay_url: Option<RelayUrl> = addr_val["relay"]
            .as_str()
            .or_else(|| client.address.as_deref())
            .and_then(|s| s.parse().ok());
        let ip_addrs: Vec<SocketAddr> = addr_val["addrs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str()?.parse().ok())
            .collect();

        let active = self.ensure(client).await?;
        if active.relay.is_some() && !is_relay_connected(&active.endpoint) {
            let _ = timeout(RELAY_ONLINE_TIMEOUT, active.endpoint.online()).await;
        }

        let conn = self.connect(&active, target_id, relay_url, &ip_addrs).await?;
        let _guard = ActiveGuard::connection(&active, &conn);

        let mut envelope = json!({
            "grant": handoff["grant"],
            "request": handoff["request"],
        });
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
        Ok((response, path))
    }

    /// Returns the existing open connection to `target`, or opens a new one (dialing via relay alone while
    /// connected to our relay so one-way paths never break the handshake, then briefly waiting for direct upgrade).
    async fn connect(
        &self,
        active: &Arc<ActiveEndpoint>,
        target: EndpointId,
        relay: Option<RelayUrl>,
        ip_addrs: &[SocketAddr],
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

        // Dial via relay alone while connected to our relay so a one-way LAN/firewall path cannot stall QUIC Initials.
        let relayed = is_relay_connected(&active.endpoint);
        let dial_addr = match relay {
            Some(ref url) if relayed => EndpointAddr::new(target).with_relay_url(url.clone()),
            Some(ref url) => {
                let mut addr = EndpointAddr::new(target).with_relay_url(url.clone());
                for ip in ip_addrs {
                    addr = addr.with_ip_addr(*ip);
                }
                addr
            }
            None => {
                let mut addr = EndpointAddr::new(target);
                for ip in ip_addrs {
                    addr = addr.with_ip_addr(*ip);
                }
                addr
            }
        };

        let connection = timeout(DIAL_TIMEOUT, active.endpoint.connect(dial_addr, PEER_ALPN))
            .await
            .context("timed out connecting to peer over iroh")?
            .context("failed to connect to peer over iroh")?;

        // Give iroh's hole-punching a brief grace window to upgrade from relay to direct LAN/UDP before sending payload.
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

        let peer = Arc::new(PeerConnection {
            connection: connection.clone(),
            last_used: Arc::new(std::sync::Mutex::new(Instant::now())),
            active_calls: Arc::new(AtomicUsize::new(0)),
        });

        // Close this peer connection once it has been idle for `CONN_IDLE`.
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

    /// Lazily binds the device's single iroh `Endpoint`, spawns the accept loop and idle-close watchdog.
    async fn ensure(&self, client: &Arc<Client>) -> Result<Arc<ActiveEndpoint>> {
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

        let saved_port = if uses_device_key { read_saved_port(&client.home) } else { 0 };
        let endpoint = bind_endpoint(secret_key, relay_mode.clone(), probes.clone(), saved_port)
            .await
            .or_else(|err| {
                if saved_port == 0 {
                    return Err(err);
                }
                // Saved UDP port is busy; fall back to an ephemeral port.
                Ok(None)
            })?;
        let endpoint = match endpoint {
            Some(ep) => ep,
            None => {
                let fallback_key = if uses_device_key { client.key.clone() } else { link.key.clone() };
                bind_endpoint(fallback_key, relay_mode, probes, 0)
                    .await?
                    .context("failed to bind iroh endpoint")?
            }
        };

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

        let accept_ep = endpoint.clone();
        let accept_last = last_used.clone();
        let accept_calls = active_calls.clone();
        let accept_task = tokio::spawn(accept_loop(weak_client.clone(), accept_ep, accept_last, accept_calls)).abort_handle();

        // Watchdog that closes the endpoint cleanly after `ENDPOINT_IDLE` of inactivity so the Relay DO hibernates.
        let idle_client = weak_client;
        let idle_last = last_used.clone();
        let idle_calls = active_calls.clone();
        let idle_ep = endpoint.clone();
        let idle_task = tokio::spawn(async move {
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
                                // Only close when no outgoing connections remain open.
                                let has_open = if let Some(a) = state.as_ref() {
                                    let mut out = a.outgoing.lock().await;
                                    out.retain(|_, c| c.connection.close_reason().is_none());
                                    !out.is_empty()
                                } else {
                                    false
                                };
                                if !has_open {
                                    state.take()
                                } else {
                                    None
                                }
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
        .abort_handle();

        let active = Arc::new(ActiveEndpoint {
            endpoint,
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

    fn current_stamp(&self) -> Option<String> {
        self.access_stamp.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn set_stamp(&self, stamp: String) {
        *self.access_stamp.write().unwrap_or_else(|e| e.into_inner()) = Some(stamp);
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
    port: u16,
) -> Result<Option<Endpoint>> {
    let ep = Endpoint::builder(presets::Minimal)
        .secret_key(secret_key)
        .alpns(vec![PEER_ALPN.to_vec()])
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
    active.idle_task.abort();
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
    // Always close the endpoint cleanly so the Relay DO WebSocket and UDP socket are released immediately.
    active.endpoint.close().await;
}

fn is_relay_connected(endpoint: &Endpoint) -> bool {
    use iroh::Watcher;
    endpoint.home_relay_status().get().iter().any(|s| s.is_connected())
}

/// Returns `"direct"` if the currently selected QUIC path is direct UDP, else `"relay"`.
pub(crate) fn selected_path(connection: &Connection) -> &'static str {
    match connection.paths().iter().find(|p| p.is_selected()) {
        Some(p) if !p.is_relay() => "direct",
        _ => "relay",
    }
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

/// Verifies the edge-signed peer grant and R2 access stamp, then executes the request through `Client::answer_request`.
async fn handle_peer_stream(
    client: &Arc<Client>,
    conn: &Connection,
    remote_id: EndpointId,
    recv: &mut iroh::endpoint::RecvStream,
) -> Value {
    let refuse = |id: Value, why: &str| {
        let status = Status::new(code::PERMISSION_DENIED, "PEER_GRANT_REFUSED", why);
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
    let request = envelope["request"].clone();
    let req_id = request["id"].clone();
    let caller_device = match verify_peer_grant(client, remote_id, &envelope["grant"], &envelope["run"]).await {
        Ok(caller) => caller,
        Err(why) => {
            client.report(json!({
                "name": "one.client.peer.refused",
                "attributes": {"one.why": format!("{why:#}"), "one.peer": remote_id.to_string().chars().take(8).collect::<String>()},
            }));
            return refuse(req_id, &format!("{why:#}"));
        }
    };
    client.peer.track_incoming(caller_device.clone(), conn.clone()).await;

    let began = Instant::now();
    let tool = request["params"]["name"].as_str().unwrap_or_default().to_owned();
    let response = client.answer_request(request).await;
    let path = selected_path(conn);
    client.report(json!({
        "name": "one.peer.answered",
        "took": began.elapsed().as_secs_f64() * 1000.0,
        "attributes": {
            "one.path": path,
            "one.tool": tool,
            "one.peer": caller_device.chars().take(8).collect::<String>(),
        },
    }));
    response
}

/// Verifies that `grant` was signed by the network's edge key (`theirs.edge`), targets this device,
/// matches the peer's QUIC identity (directly or via run attestation), has not expired, and matches
/// the network's live R2 access stamp.
async fn verify_peer_grant(
    client: &Arc<Client>,
    remote_id: EndpointId,
    grant: &Value,
    run: &Value,
) -> Result<String> {
    let (Some(by), Some(payload), Some(signature)) = (
        grant["by"].as_str(),
        grant["payload"].as_str(),
        grant["signature"].as_str(),
    ) else {
        bail!("Missing peer grant");
    };
    let theirs = client.theirs(None).await.context("This device has not loaded its network's edge key yet")?;
    let edge = theirs.edge.as_deref().context("Network edge signing key is unavailable")?;
    if by != edge {
        bail!("Peer grant was not signed by this network's edge");
    }
    if !transport::verified(by, &format!("{PEER_GRANT}{payload}"), signature) {
        bail!("Peer grant signature is invalid");
    }
    let claims: PeerGrantClaims = serde_json::from_str(payload).context("Peer grant payload is malformed")?;
    let me = client.key();
    if claims.target != me {
        bail!("Peer grant was issued for a different device");
    }
    let now = auth::now();
    if now > claims.exp || claims.at.abs_diff(now) > signed::FRESH {
        bail!("Peer grant has expired");
    }
    if claims.who != theirs.who {
        bail!("Peer grant owner does not match this device's user");
    }
    // Verify the QUIC peer's TLS key matches the granted caller (either directly or via device-signed run attestation).
    let remote_hex = remote_id.to_string();
    if remote_hex != claims.caller {
        let attested = run["device"].as_str() == Some(claims.caller.as_str())
            && run["attestation"]
                .as_str()
                .is_some_and(|sig| transport::verified(&claims.caller, &format!("one/run/1\n{remote_hex}"), sig));
        if !attested {
            bail!("Peer QUIC identity does not match the granted caller");
        }
    }
    // Check R2 access stamp so revoked devices or grants stop working immediately.
    let known = client.peer.current_stamp();
    if known.as_deref() != Some(claims.stamp.as_str()) {
        // Refresh the authoritative access stamp from the edge (one R2 HEAD) and invalidate `theirs` if changed.
        let network = client.link().network.context("This device is not in a network")?;
        let live = network
            .stamp(&client.key)
            .await
            .context("Could not verify current access stamp with the edge")?;
        let Some(live) = live else {
            bail!("Access stamp unavailable; refusing direct peer call");
        };
        if known.as_deref() != Some(live.as_str()) {
            client.peer.set_stamp(live.clone());
            client.clear_theirs().await;
        }
        if live != claims.stamp {
            bail!("Access has changed since this peer grant was issued");
        }
    }
    Ok(claims.caller)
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
            "result": {
                "isError": true,
                "content": [{ "type": "text", "text": error["message"].as_str().unwrap_or("The peer device refused") }],
            },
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
