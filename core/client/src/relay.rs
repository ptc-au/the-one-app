//! The network's relay, n0's own (`iroh-relay`), which one network server runs at a time, the one the edge names
//! (`core/runtime/src/serve/tunnel.rs`), on its loopback, behind the network's relay tunnel. The program keeping
//! the server running runs it (`one serve run`), so it goes on as one build of the server takes over from another,
//! every device staying
//! connected to it. Every device and server reaches it at the
//! network's address, which the edge passes `/relay` of on to that tunnel (`core/edge/relay/relay.ts`): it helps two
//! of them connect directly, and carries their traffic where no direct path exists. It's plain HTTP here, Cloudflare
//! holding the TLS, and has no QUIC address discovery, which needs UDP that a tunnel doesn't carry.
//! Why self-hosted: n0's free public relays are rate-limited with no SLA (dev only), and managed Pro ($19/mo) breaks
//! the $5–10/mo self-hosted budget (`VISION.md`).
//!
//! It admits only the network's own, as the edge says of each key and the token it shows (`/relay/admits`), and keeps
//! which devices are connected, by which runs of their clients, which the server says at the edge as it says what it is
//! (`core/runtime/src/serve/presence.rs`): a device is here while it's connected to the network's relay, and any of
//! the network's servers reaches it there, by a run's key (`ask_run`). Each run says in what it shows whether it
//! answers the device's own tools (`Network::shown`): the app does, and a `one` command run from a terminal doesn't.
//!
//! iroh-relay asks who someone is only as they connect, so a run's connection is closed as the token it showed ends:
//! a client renews its token as it ends and makes a new run with it (`relink` in `auth.rs`), and
//! a device removed from its network is given no new token, so it's here for an hour at most after that, where it
//! stayed connected for as long as its connection lasted.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::Notify;

use anyhow::{Context, Result};
use crate::Network;
use iroh::SecretKey;
use data_encoding::BASE64URL_NOPAD;
use iroh_relay::server::clients::Clients;
use iroh_relay::server::{Access, AccessControl, ClientRequest, ConnectionId, RelayConfig, Server, ServerConfig};

/// The relay while it runs, the devices connected to it, by each connection, and what's notified as they change.
pub struct Relay {
    pub server: Server,
    pub devices: Devices,
    pub changed: Arc<Notify>,
}

impl Relay {
    /// The runs of clients connected to it, each as the device it's for, its own key, and whether it answers the
    /// device's own tools, where it says.
    pub fn runs(&self) -> Vec<(String, String, Option<bool>)> {
        runs(&self.devices)
    }
}

/// The runs of clients `devices` says are connected, each once (`Relay::runs`).
pub fn runs(devices: &Devices) -> Vec<(String, String, Option<bool>)> {
    let mut runs: Vec<_> = devices.lock().expect("no connection panics").values().cloned().collect();
    runs.sort();
    runs.dedup();
    runs
}

/// The device each connection that's a device's run of its client is for, that run's key, and whether it answers the
/// device's own tools, where it says: a client from before 2 Dec doesn't.
pub type Devices = Arc<Mutex<HashMap<ConnectionId, (String, String, Option<bool>)>>>;

/// Starts the relay on `port` of the loopback, or any free one with `0`, admitting whom `network`'s edge admits, as
/// the server whose key is `key` asks it. Gives it and its port.
pub async fn start(network: Network, key: SecretKey, listen: SocketAddr) -> Result<(Relay, u16)> {
    let devices = Devices::default();
    let changed = Arc::new(Notify::new());
    let mut relay = RelayConfig::new(listen);
    relay.tls = None;
    let clients = Arc::new(OnceLock::new());
    relay.access = Arc::new(Admit { network, key, devices: devices.clone(), changed: changed.clone(), clients: clients.clone() });
    let mut config = ServerConfig::default();
    config.relay = Some(relay);
    let server = Server::spawn(config).await.context("the relay didn't start")?;
    let _ = clients.set(server.relay_service().context("the relay has no service")?.clients().clone());
    let port = server.http_addr().context("the relay has no address")?.port();
    Ok((Relay { server, devices, changed }, port))
}

/// Who the relay admits: the network's own, as the edge says.
struct Admit {
    network: Network,
    key: SecretKey,
    devices: Devices,
    changed: Arc<Notify>,
    /// Its connections, once it's started, to close one whose token ended.
    clients: Arc<OnceLock<Clients>>,
}

impl std::fmt::Debug for Admit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("Admit").field("network", &self.network.address).finish_non_exhaustive()
    }
}

impl AccessControl for Admit {
    async fn on_connect(&self, request: &ClientRequest) -> Access {
        let endpoint = request.endpoint_id().to_string();
        let token = request.auth_token();
        match self.network.admits(&self.key, &endpoint, token.as_deref()).await {
            Ok(Some(device)) => {
                // A server is for itself, and isn't a device.
                if device != endpoint {
                    let tools = token.as_deref().and_then(|token| token.split('.').nth(3)).map(|tools| tools == "tools");
                    self.devices.lock().expect("no connection panics").insert(request.connection_id(), (device, endpoint, tools));
                    self.changed.notify_one();
                }
                // A server's token doesn't end.
                if let Some(ends) = token.as_deref().and_then(ends) {
                    let (clients, run, connection) = (self.clients.clone(), request.endpoint_id(), request.connection_id());
                    tokio::spawn(async move {
                        tokio::time::sleep(ends.duration_since(SystemTime::now()).unwrap_or_default()).await;
                        if let Some(clients) = clients.get() {
                            clients.disconnect(run, Some(connection));
                        }
                    });
                }
                Access::Allow
            }
            Ok(None) => Access::Deny { reason: Some("This network doesn't know you".to_owned()) },
            Err(error) => Access::Deny { reason: Some(format!("The network's edge couldn't say who you are: {error:#}")) },
        }
    }

    fn on_disconnect(&self, _endpoint: iroh::EndpointId, connection: ConnectionId) {
        if self.devices.lock().expect("no connection panics").remove(&connection).is_some() {
            self.changed.notify_one();
        }
    }
}

/// When the token a client's run shows ends, as it says (`until`, in its claims, its first part), which the edge
/// checked as it admitted it: none for a server's.
fn ends(shown: &str) -> Option<SystemTime> {
    let claims = BASE64URL_NOPAD.decode(shown.split('.').next()?.as_bytes()).ok()?;
    let until = serde_json::from_slice::<serde_json::Value>(&claims).ok()?["until"].as_u64()?;
    Some(UNIX_EPOCH + Duration::from_millis(until))
}
