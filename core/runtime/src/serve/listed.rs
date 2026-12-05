//! Which of the apps deployed here the network still lists: the bucket's `network/deployed/` names each app's listing,
//! and deleting an app takes its listing away, as restoring it puts it back (Soft Delete). A server serves an app only
//! while its listing is there: one removed is unloaded and its programs stopped, one restored is loaded again.
use super::Server;
use crate::database::bucket::BucketStore;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;

/// How often the listings are looked at, in seconds. Each look is one listing of the bucket, which it bills.
pub const EVERY: u64 = 30;

impl Server {
    /// The apps deployed here, by name: where each came from, whether it's trusted, and which listing lists it.
    pub(super) fn deployed_here(&self) -> serde_json::Map<String, Value> {
        std::fs::read(self.config.work.join("deployed.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// Stops serving `app`: calls to it are refused from now, and its programs on this server end, as its process does.
    pub fn unload(&self, app: &str) {
        self.apps.write().unwrap().remove(app);
        self.held.programs.stop_all(app);
    }

    /// Unloads each app deployed here whose listing is gone from `listed`, and loads each whose listing is back.
    pub(super) async fn follow(&self, listed: &HashSet<String>) -> anyhow::Result<()> {
        for (name, kept) in self.deployed_here() {
            let here = listed.contains(kept["listing"].as_str().unwrap_or_default());
            let loaded = self.served(&name).is_some();
            if loaded && !here {
                self.unload(&name);
            } else if !loaded && here {
                self.load_deployed(&name, &kept).await?;
            }
        }
        Ok(())
    }

    /// Loads the app deployed here as `kept` says, built from its repo as it's kept in this server's work folder.
    pub(super) async fn load_deployed(&self, name: &str, kept: &Value) -> anyhow::Result<()> {
        let from = kept["from"].clone();
        let repo = self.source(from["source"].as_str().unwrap_or_default());
        let (commit, path) =
            (from["commit"].as_str().unwrap_or_default().to_string(), from["path"].as_str().unwrap_or("").to_string());
        let (name, builds) = (name.to_string(), self.config.work.join("builds"));
        let built = {
            let name = name.clone();
            tokio::task::spawn_blocking(move || crate::apps::build_from(&repo, &commit, &path, &name, &builds))
                .await??
        };
        self.load(built, from, kept["trusted"] != false).await
    }

    /// Looks at the bucket's listings, once.
    pub async fn listings(self: &Arc<Self>) -> anyhow::Result<()> {
        let bucket = self.config.bucket.clone();
        let listed: HashSet<String> =
            tokio::task::spawn_blocking(move || bucket.list("network/deployed/")).await??.into_iter().collect();
        self.follow(&listed).await
    }
}
