//! The network's list of servers (`network/servers`), cached in memory and cleared when presence changes.
use super::Server;
use crate::database::bucket::BucketStore;

#[derive(Default)]
pub struct Known {
    keys: Option<Vec<String>>,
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

    /// Reads the list again at its next use.
    pub(super) fn forget_servers(&self) {
        *self.known.lock().unwrap() = Known::default();
    }
}
