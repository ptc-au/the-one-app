//! The network's list of servers (`network/servers`), where each is reached, and whether it answers.
use super::Server;
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::HashMap;

/// What this server has read of `network/servers` and each server's address, kept in memory, and read again as the edge
/// says one came or went (`presence.rs`).
#[derive(Default)]
pub struct Known {
    keys: Option<Vec<String>>,
    addresses: HashMap<String, ::iroh::EndpointAddr>,
}

impl Server {
    /// The network's list of servers (`network/servers`).
    pub(super) async fn server_keys(&self) -> Result<Vec<String>, String> {
        if let Some(keys) = &self.known.lock().unwrap().keys {
            return Ok(keys.clone());
        }
        let bucket = self.config.bucket.clone();
        let keys: Vec<String> = tokio::task::spawn_blocking(move || bucket.read("network/servers"))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
            .and_then(|(b, _)| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        self.known.lock().unwrap().keys = Some(keys.clone());
        Ok(keys)
    }

    /// Reads the list and the addresses again at their next use.
    pub(super) fn forget_servers(&self) {
        *self.known.lock().unwrap() = Known::default();
    }

    /// Where the server `key` said it's reached (`servers/<key>/address`).
    async fn server_address(&self, key: &str) -> Option<::iroh::EndpointAddr> {
        if let Some(address) = self.known.lock().unwrap().addresses.get(key) {
            return Some(address.clone());
        }
        let bucket = self.config.bucket.clone();
        let at = format!("servers/{key}/address");
        let address = tokio::task::spawn_blocking(move || bucket.read(&at).ok().flatten()).await.ok().flatten();
        let address: ::iroh::EndpointAddr = address.and_then(|(b, _)| serde_json::from_slice(&b).ok())?;
        self.known.lock().unwrap().addresses.insert(key.to_string(), address.clone());
        Some(address)
    }

    /// What the server `key` answers `message` over iroh, where it answers at all: where it isn't reached, iroh's
    /// connection says so as QUIC's idle timeout ends it.
    async fn asked(&self, key: &str, address: &::iroh::EndpointAddr, message: &Value) -> Option<Value> {
        let answer = async {
            let reached = self.reach(key, address).await.ok()?;
            reached.ask(message.to_string().as_bytes(), |_| {}).await.ok()
        }
        .await;
        // Where it doesn't answer, it may be at another address now.
        let Some(answer) = answer else { return self.known.lock().unwrap().addresses.remove(key).and(None) };
        serde_json::from_slice(&answer).ok()
    }

    /// Whether the server `key` answers: it wrote its address (`servers/<key>/address`) and answers MCP's `ping` there. A
    /// server that can't reach anyone (it isn't listening over iroh) knows only whether others wrote an address.
    pub(super) async fn answers(&self, key: &str) -> bool {
        let Some(address) = self.server_address(key).await else { return false };
        if self.endpoint.get().is_none() {
            return true;
        }
        let ping = json!({ "jsonrpc": "2.0", "id": 0, "method": "ping" });
        self.asked(key, &address, &ping).await.is_some()
    }
}
