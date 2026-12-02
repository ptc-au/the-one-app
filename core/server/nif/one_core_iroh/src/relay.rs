//! The network's relay, n0's own (`iroh-relay`), which one network server runs at a time, the one the edge names
//! (`OneCore.Tunnel`), on its loopback, behind the network's relay tunnel. Every device and server reaches it at the
//! network's address, which the edge passes `/relay` of on to that tunnel (`core/edge/relay/relay.ts`): it helps two
//! of them connect directly, and carries their traffic where no direct path exists. It's plain HTTP here, Cloudflare
//! holding the TLS, and has no QUIC address discovery, which needs UDP that a tunnel doesn't carry.
//!
//! It admits only the network's own, as the edge says of each key and the token it shows (`/relay/admits`), and keeps
//! which devices are connected, by which runs of their clients, which the server says at the edge as it says what it is
//! (`OneCore.Servers.say/0`): a device is here while it's connected to the network's relay, and any of the network's
//! servers reaches it there, by a run's key (`ask_run`). Each run says in what it shows whether it answers the
//! device's own tools (`Network::shown`): the app does, and a `one` command run from a terminal doesn't.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use client::Network;
use iroh::SecretKey;
use iroh_relay::server::{Access, AccessControl, ClientRequest, ConnectionId, RelayConfig, Server, ServerConfig};

/// The relay while it runs, and the devices connected to it, by each connection.
pub struct Relay {
    pub server: Server,
    pub devices: Devices,
}

/// The device each connection that's a device's run of its client is for, that run's key, and whether it answers the
/// device's own tools, where it says: a client from before 2 Dec doesn't.
pub type Devices = Arc<Mutex<HashMap<ConnectionId, (String, String, Option<bool>)>>>;

/// Starts the relay on `port` of the loopback, or any free one with `0`, admitting whom `network`'s edge admits, as
/// the server whose key is `key` asks it. Gives it and its port.
pub async fn start(network: Network, key: SecretKey, port: u16) -> Result<(Relay, u16)> {
    let devices = Devices::default();
    let mut relay = RelayConfig::new(SocketAddr::from(([127, 0, 0, 1], port)));
    relay.tls = None;
    relay.access = Arc::new(Admit { network, key, devices: devices.clone() });
    let mut config = ServerConfig::default();
    config.relay = Some(relay);
    let server = Server::spawn(config).await.context("the relay didn't start")?;
    let port = server.http_addr().context("the relay has no address")?.port();
    Ok((Relay { server, devices }, port))
}

/// Who the relay admits: the network's own, as the edge says.
struct Admit {
    network: Network,
    key: SecretKey,
    devices: Devices,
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
                }
                Access::Allow
            }
            Ok(None) => Access::Deny { reason: Some("This network doesn't know you".to_owned()) },
            Err(error) => Access::Deny { reason: Some(format!("The network's edge couldn't say who you are: {error:#}")) },
        }
    }

    fn on_disconnect(&self, _endpoint: iroh::EndpointId, connection: ConnectionId) {
        self.devices.lock().expect("no connection panics").remove(&connection);
    }
}
