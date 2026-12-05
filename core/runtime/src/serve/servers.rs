//! The network's list of servers (`network/servers`): a server alone only takes one off it, so a hacked one can't put its
//! own there (`OneCore.Servers`). A server that joined once and never came back, as one does that started in a new work
//! folder, stays on it and a client that asks each in turn waits on it, so each server takes off those that have not
//! answered for long enough.
use super::Server;
use crate::database::bucket::BucketStore;
use serde_json::json;
use std::time::{Duration, Instant};

/// How often the servers on the list are asked, in seconds.
pub const EVERY: u64 = 60;

/// How long a server has gone without answering, from the first time it didn't, before it's taken off the list: one that's
/// down for a restart, the night or a week away comes back to it, as a server taken off is put back only by an owner.
pub const DEAD_AFTER: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// How long a server has to answer a ping (`ping`, as `OneCore.Server.ping/2` asks).
const WITHIN: Duration = Duration::from_secs(5);

impl Server {
    /// Whether the server `key` answers: it wrote its address (`servers/<key>/address`) and answers MCP's `ping` there. A
    /// server that can't reach anyone (it isn't listening over iroh) knows only whether others wrote an address.
    pub(super) async fn answers(&self, key: &str) -> bool {
        let bucket = self.config.bucket.clone();
        let at = format!("servers/{key}/address");
        let address = tokio::task::spawn_blocking(move || bucket.read(&at).ok().flatten()).await.ok().flatten();
        let Some(address) = address.and_then(|(b, _)| serde_json::from_slice::<::iroh::EndpointAddr>(&b).ok()) else {
            return false;
        };
        if self.endpoint.get().is_none() {
            return true;
        }
        let Ok(reached) = self.reach(key, &address).await else { return false };
        let ping = json!({ "jsonrpc": "2.0", "id": 0, "method": "ping" }).to_string();
        tokio::time::timeout(WITHIN, reached.ask(ping.as_bytes(), |_| {})).await.is_ok_and(|answered| answered.is_ok())
    }

    /// Takes off the network's list each server, but this one, that hasn't answered for `dead_after`, keeping the last
    /// server as `OneCore.Servers.List.remove/2` does.
    pub async fn prune(&self, dead_after: Duration) -> Result<(), String> {
        let bucket = self.config.bucket.clone();
        let listed: Vec<String> = tokio::task::spawn_blocking(move || bucket.read("network/servers"))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?
            .and_then(|(b, _)| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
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
