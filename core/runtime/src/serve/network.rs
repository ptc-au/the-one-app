//! Registers this server in the network's bucket (`servers/<key>/address`, `servers/<key>/name`, `network/servers`).
use super::Server;
use crate::database::bucket::BucketStore;
use iroh::EndpointAddr;
use serde_json::json;

const NETWORK: &str = "network";

impl Server {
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
}
