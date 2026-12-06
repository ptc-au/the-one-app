//! The runtime as one of the network's servers: it joins the network as a server given the network's keys does as it
//! first starts, so its key is on the network's list, and the edge takes what it signs as a server's (`/vault/fetch`,
//! `/sign-in/ask`).
use super::{Principal, Server};
use iroh::EndpointAddr;
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::sync::Arc;

const NETWORK: &str = "network";

impl Server {
    /// Puts this server, whose key is `key`, on the network's list, and says how to reach it
    /// and what it's called. One that joined before is on it already, and writes only where it's reached now.
    pub(super) async fn join(&self, key: &str, address: &EndpointAddr) -> anyhow::Result<()> {
        let bucket = self.config.bucket.clone();
        let (key, address) = (key.to_string(), serde_json::to_vec(address)?);
        let name = self.config.name.clone();
        tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
            bucket.write(&format!("servers/{key}/address"), &address)?;
            bucket.write(&format!("servers/{key}/name"), json!(name).to_string().as_bytes())?;
            bucket.update(&format!("{NETWORK}/servers"), &|was| {
                let mut listed: Vec<String> = was.and_then(|w| serde_json::from_slice(w).ok()).unwrap_or_default();
                if !listed.contains(&key) {
                    listed.push(key.clone());
                }
                serde_json::to_vec(&listed).expect("a list")
            })?;
            Ok(())
        })
        .await??;
        Ok(())
    }

    /// Sets the network up as its first server starts, as One Core's `Lifecycle.found/1` did: given its first owner
    /// where it has none yet, its apps are deployed for the network (a network being built's from its checkout, any
    /// other's the core's at this build) and the owner is written (`network/owner`, once). Then, as at each start, the
    /// apps that hook `owner` are told who it is, so Permissions' tuple that makes them its owner is there. A collect
    /// leaves out an app that couldn't answer, as One Core's does: one whose database another
    /// server holds, as the network's Cloudflare server does while it's active, is told at the next start. Gives its first owner.
    pub(super) async fn set_up(self: &Arc<Self>) -> anyhow::Result<Value> {
        if let Some(owner) = &self.config.first_owner
            && self.network_owner().await.map_err(anyhow::Error::msg)?.is_null()
        {
            match &self.config.apps {
                Some(apps) => self.deploy_folders(apps).await?,
                None => self.update_core_apps().await.map_err(anyhow::Error::msg)?,
            }
            let (bucket, owner) = (self.config.bucket.clone(), owner.clone());
            tokio::task::spawn_blocking(move || bucket.write_if_absent("network/owner", owner.as_bytes())).await??;
        }
        let who = self.network_owner().await.map_err(anyhow::Error::msg)?;
        let Some(who_str) = who.as_str() else {
            return Ok(who);
        };
        if let Err(why) = self.permissions_ensure_owner(who_str).await {
            eprintln!("Couldn't record the network's first owner in permissions, so it's tried at the next start: {why}");
        }
        let network = Principal {
            actor: None,
            subject: Some(NETWORK.into()),
            caller: json!({ "kind": "housekeeping", "permissions": [] }),
        };
        if let Err(why) = self.hook("collect", "owner", json!({ "who": who }), &network).await {
            eprintln!("Couldn't tell every app who the network's first owner is, so it's told at the next start: {why}");
        }
        Ok(who)
    }
}
