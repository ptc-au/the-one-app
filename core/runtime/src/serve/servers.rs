//! The network's list of servers (`network/servers`): a server alone only takes one off it, so a hacked one can't put its
//! own there. One that joined once and never came back stays on it until an owner takes it off (`remove_server`).
use super::Server;
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

/// What this server has read of `network/servers` and each server's address, kept in memory: a server that joins, is
/// taken off or comes back at another address says so (`one/servers`), and each looks again then, and as the edge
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

    /// `one/servers` from another of the network's servers, `from`, which joined, was taken off or is at another address.
    pub(super) async fn servers_changed(self: &Arc<Self>, from: &str) -> Result<Value, String> {
        self.forget_servers();
        if !self.server_keys().await?.iter().any(|k| k == from) {
            return Err("Only the network's servers say they changed".into());
        }
        Ok(json!({}))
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

    /// Tells each of the network's other servers `method`, waiting for each to
    /// say it's done, and gives those that didn't.
    pub(super) async fn tell_servers(&self, method: &str, params: Value) -> Vec<String> {
        let message = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let others: Vec<String> =
            self.server_keys().await.unwrap_or_default().into_iter().filter(|k| *k != self.config.key).collect();
        let told = futures::future::join_all(others.iter().map(|key| async {
            let address = self.server_address(key).await?;
            self.asked(key, &address, &message).await.filter(|answer| answer.get("error").is_none())
        }))
        .await;
        others.into_iter().zip(told).filter(|(_, told)| told.is_none()).map(|(key, _)| key).collect()
    }

    /// `one/renamed` from another of the network's servers, `from`: lets go of what this server holds of `who`, who is
    /// moving to another name, and reads again what names them, as One Core's servers do when told.
    pub(super) async fn renamed_elsewhere(self: &Arc<Self>, from: &str, params: &Value) -> Result<Value, String> {
        if !self.server_keys().await?.iter().any(|k| k == from) {
            return Err("Only the network's servers say who was renamed".into());
        }
        let who = params["who"].as_str().unwrap_or_default();
        if !who.starts_with("users/") || who.contains("..") || who.len() <= "users/".len() {
            return Err(format!("{who:?} isn't a user"));
        }
        self.actors.release(who);
        self.forget_reach();
        if params["moved"] == true {
            self.listings().await.map_err(|e| format!("{e:#}"))?;
        }
        Ok(json!({}))
    }

    /// `one/deployed` from another of the network's servers, `from`: it wrote a listing, which this server reads now.
    pub(super) async fn deployed_elsewhere(self: &Arc<Self>, from: &str) -> Result<Value, String> {
        if !self.server_keys().await?.iter().any(|k| k == from) {
            return Err("Only the network's servers say what was deployed".into());
        }
        self.listings().await.map_err(|e| format!("{e:#}"))?;
        Ok(json!({}))
    }
}
