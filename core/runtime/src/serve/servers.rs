//! The network's list of servers (`network/servers`): a server alone only takes one off it, so a hacked one can't put its
//! own there (`OneCore.Servers`). A server that joined once and never came back, as one does that started in a new work
//! folder, stays on it and a client that asks each in turn waits on it, so each server takes off those that have not
//! answered for long enough.
use super::Server;
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How often the servers on the list are asked, in seconds.
pub const EVERY: u64 = 60;

/// How long a server has gone without answering, from the first time it didn't, before it's taken off the list: one that's
/// down for a restart, the night or a week away comes back to it, as a server taken off is put back only by an owner.
pub const DEAD_AFTER: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// How long a server has to answer a ping (`ping`, as `OneCore.Server.ping/2` asks).
const WITHIN: Duration = Duration::from_secs(5);

impl Server {
    /// The network's list of servers (`network/servers`).
    pub(super) async fn server_keys(&self) -> Result<Vec<String>, String> {
        let bucket = self.config.bucket.clone();
        Ok(tokio::task::spawn_blocking(move || bucket.read("network/servers"))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
            .and_then(|(b, _)| serde_json::from_slice(&b).ok())
            .unwrap_or_default())
    }

    /// Where the server `key` said it's reached (`servers/<key>/address`).
    async fn server_address(&self, key: &str) -> Option<::iroh::EndpointAddr> {
        let bucket = self.config.bucket.clone();
        let at = format!("servers/{key}/address");
        let address = tokio::task::spawn_blocking(move || bucket.read(&at).ok().flatten()).await.ok().flatten();
        address.and_then(|(b, _)| serde_json::from_slice(&b).ok())
    }

    /// What the server `key` answers `message` over iroh within `WITHIN`, where it answers at all.
    async fn asked(&self, key: &str, address: &::iroh::EndpointAddr, message: &Value) -> Option<Value> {
        let reached = self.reach(key, address).await.ok()?;
        let answer =
            tokio::time::timeout(WITHIN, reached.ask(message.to_string().as_bytes(), |_| {})).await.ok()?.ok()?;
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

    /// Tells each of the network's other servers `method`, as `OneCore.Server.notify_servers/3` does, waiting for each to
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
    /// moving to another name, and reads again what names them, as One Core's servers do when told (`OneCore.Renames`).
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

    /// Takes off the network's list each server, but this one, that hasn't answered for `dead_after`, keeping the last
    /// server as `OneCore.Servers.List.remove/2` does.
    pub async fn prune(&self, dead_after: Duration) -> Result<(), String> {
        let listed = self.server_keys().await?;
        let others: Vec<&String> = listed.iter().filter(|k| **k != self.config.key).collect();
        let answered = futures::future::join_all(others.iter().map(|k| self.answers(k))).await;
        // Where none answers, it's this server that's cut off, as far as it can tell, so it takes none off.
        if !answered.iter().any(|a| *a) {
            return Ok(());
        }
        let now = Instant::now();
        let mut dead = vec![];
        {
            let mut silent = self.held.silent.lock().unwrap();
            silent.retain(|k, _| listed.contains(k));
            for (key, answered) in others.iter().zip(answered) {
                if answered {
                    silent.remove(*key);
                } else if now.duration_since(*silent.entry((*key).clone()).or_insert(now)) >= dead_after {
                    dead.push((*key).clone());
                }
            }
        }
        if dead.is_empty() {
            return Ok(());
        }
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || {
            bucket.update("network/servers", &|was| {
                let listed: Vec<String> = was.and_then(|b| serde_json::from_slice(b).ok()).unwrap_or_default();
                let kept: Vec<&String> = listed.iter().filter(|k| !dead.contains(k)).collect();
                // The network keeps a server.
                let kept = if kept.is_empty() { listed.iter().collect() } else { kept };
                serde_json::to_vec(&kept).unwrap_or_default()
            })
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}
