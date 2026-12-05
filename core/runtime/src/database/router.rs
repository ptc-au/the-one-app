//! Routing a query or mutation for a database to its lease holder, with room for a phone's
//! local read replica and queued mutations replaying the same log.
use crate::database::bucket::{BlobCodec, BucketStore};
use crate::database::format::LogEntry;
use crate::database::lease::{ReadConsistency, TakeWhy, Takes};
use crate::database::storage::{DatabaseStorage, SqlTx, StorageError, apply_entries};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Identifies one database Actor instance (e.g. `users/alice/own/agent-board/`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct DatabaseId {
    pub prefix: String,
    pub alarm_prefix: String,
}

/// Result of routing a query or mutation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RouteDecision {
    /// This server holds the lease; run locally.
    Local,
    /// Forward the call to `holder`.
    Forward { holder: String },
    /// No holder or holder unreachable; take over locally if `takes == Takes::Yes`.
    TakeOver { previous: Option<String>, why: TakeWhy },
}

/// Transport for forwarding a call to the server that holds a database's lease.
pub trait PeerForwarder: Send + Sync {
    fn forward(&self, server: &str, db: &DatabaseId, method: &str, args: &Value) -> Result<Option<Value>>;
}

/// Manages open database leases on this server and routes queries/mutations to each database's holder.
pub struct DatabaseRouter {
    pub server: String,
    pub data_dir: PathBuf,
    pub bucket: Arc<dyn BucketStore>,
    open: Mutex<HashMap<String, DatabaseStorage>>,
    known_holders: Mutex<HashMap<String, Option<String>>>,
}

impl DatabaseRouter {
    pub fn new(server: impl Into<String>, data_dir: impl Into<PathBuf>, bucket: Arc<dyn BucketStore>) -> Self {
        Self {
            server: server.into(),
            data_dir: data_dir.into(),
            bucket,
            open: Mutex::new(HashMap::new()),
            known_holders: Mutex::new(HashMap::new()),
        }
    }

    /// Decides whether to run locally, forward to a known holder, or take over.
    pub fn route(&self, db: &DatabaseId) -> RouteDecision {
        if self.open.lock().unwrap().contains_key(&db.prefix) {
            return RouteDecision::Local;
        }
        if let Some(Some(holder)) = self.known_holders.lock().unwrap().get(&db.prefix)
            && holder != &self.server
        {
            return RouteDecision::Forward { holder: holder.clone() };
        }
        RouteDecision::Local
    }

    /// Runs a transaction on the holder (locally if this server holds or takes the lease; returns `HeldBy(holder)`
    /// if another server holds it so the caller can forward via `PeerForwarder`).
    pub fn run_local<T, F>(
        &self,
        db: &DatabaseId,
        codec: &Arc<dyn BlobCodec>,
        schema: &[&str],
        consistency: ReadConsistency,
        takes: Takes,
        fun: F,
    ) -> std::result::Result<(T, u64), StorageError>
    where
        F: FnMut(&mut SqlTx<'_>) -> Result<T>,
    {
        let mut map = self.open.lock().unwrap();
        if !map.contains_key(&db.prefix) {
            let folder = self.data_dir.join(sanitize_folder(&db.prefix));
            match DatabaseStorage::open(
                self.server.clone(),
                db.prefix.clone(),
                db.alarm_prefix.clone(),
                folder,
                Arc::clone(&self.bucket),
                Arc::clone(codec),
                takes == Takes::Yes,
            ) {
                Ok(storage) => {
                    self.known_holders.lock().unwrap().insert(db.prefix.clone(), Some(self.server.clone()));
                    map.insert(db.prefix.clone(), storage);
                }
                Err(StorageError::HeldBy(holder)) => {
                    self.known_holders.lock().unwrap().insert(db.prefix.clone(), holder.clone());
                    return Err(StorageError::HeldBy(holder));
                }
                Err(e) => return Err(e),
            }
        }
        let storage = map.get_mut(&db.prefix).unwrap();
        match storage.transaction(codec, schema, consistency, fun) {
            Ok(res) => Ok(res),
            Err(StorageError::HeldBy(holder)) => {
                map.remove(&db.prefix);
                self.known_holders.lock().unwrap().insert(db.prefix.clone(), holder.clone());
                Err(StorageError::HeldBy(holder))
            }
            Err(StorageError::CodecChanged) => {
                map.remove(&db.prefix);
                Err(StorageError::CodecChanged)
            }
            Err(e) => Err(e),
        }
    }

    /// Hands on all open leases cleanly (e.g. on server shutdown when not returning).
    pub fn hand_on_all(&self, keep_copies: bool) {
        let mut map = self.open.lock().unwrap();
        for (_, mut storage) in map.drain() {
            let _ = storage.hand_on(keep_copies);
        }
    }
}

fn sanitize_folder(prefix: &str) -> String {
    prefix.replace(['/', '\\', ':'], "_")
}

// ---------------------------------------------------------------------------
// Room for phone read replicas & queued mutations (replaying the same log)
// ---------------------------------------------------------------------------

/// A mutation queued on a phone while offline or away from the holder, to be sent to the holder when reachable.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct QueuedMutation {
    pub id: String,
    pub method: String,
    pub args: Value,
    pub queued_at_ms: i64,
}

/// Read-only local copy on a phone/client that catches up by replaying the same bucket log entries.
pub struct LocalReadReplica {
    pub db_path: PathBuf,
    pub number: u64,
    pub pending: Vec<QueuedMutation>,
}

impl LocalReadReplica {
    pub fn new(db_path: PathBuf, number: u64) -> Self {
        Self { db_path, number, pending: Vec::new() }
    }

    /// Replays newly fetched log entries into the local read copy, advancing `number`.
    pub fn replay(&mut self, entries: &[LogEntry]) -> Result<u64> {
        apply_entries(entries, &self.db_path)?;
        self.number += entries.len() as u64;
        Ok(self.number)
    }

    /// Enqueues a mutation to be flushed to the holder once reachable.
    pub fn enqueue(&mut self, mutation: QueuedMutation) {
        self.pending.push(mutation);
    }
}
