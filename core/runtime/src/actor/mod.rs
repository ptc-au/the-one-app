//! Durable Object–style `Actor` host over a lease-held SQLite database (`ctx.storage.sql`, `alarm()`).
//!
//! Each Actor instance has a single lease holder across the network's servers (`DatabaseStorage`).
//! Alarms set via `ctx.storage.set_alarm` persist in SQLite + bucket alarm markers, survive restarts,
//! and fire on the holder once per due time.
use crate::database::bucket::{BlobCodec, BucketStore, PlainCodec};
use crate::database::lease::ReadConsistency;
use crate::database::router::DatabaseId;
use crate::database::storage::{DatabaseStorage, SqlTx, StorageError};
use crate::database::timers::{DueItem, ScheduledJob};
use anyhow::Result;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// Unique identifier for an Actor instance (maps 1:1 to a database lease prefix).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ActorId {
    pub app: String,
    pub key: String,
}

impl ActorId {
    pub fn new(app: impl Into<String>, key: impl Into<String>) -> Self {
        Self { app: app.into(), key: key.into() }
    }

    pub fn database_id(&self) -> DatabaseId {
        DatabaseId {
            prefix: format!("{}/own/{}/", self.key.trim_end_matches('/'), self.app),
            alarm_prefix: format!("{}/alarms/{}/", self.key.trim_end_matches('/'), self.app),
        }
    }
}

/// The `ctx.storage` interface handed to an Actor's `query`, `mutation`, and `alarm` handlers.
pub struct ActorStorage<'a, 'b> {
    tx: &'a mut SqlTx<'b>,
}

impl<'a, 'b> ActorStorage<'a, 'b> {
    /// `ctx.storage.sql.exec(sql, params)`.
    pub fn sql_exec(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Map<String, Value>>> {
        self.tx.exec(sql, params)
    }

    /// `ctx.storage.setAlarm(scheduledTime)`.
    pub fn set_alarm(&mut self, scheduled_time: i64) -> Result<()> {
        self.tx.set_alarm(scheduled_time)
    }

    /// `ctx.storage.getAlarm()`.
    pub fn get_alarm(&mut self) -> Result<Option<i64>> {
        self.tx.get_alarm()
    }

    /// `ctx.storage.deleteAlarm()`.
    pub fn delete_alarm(&mut self) -> Result<()> {
        self.tx.delete_alarm()
    }

    /// Named/repeating timer inside the transaction.
    pub fn set_timer(&mut self, tool: &str, inputs: &Value, at: Option<i64>, every: Option<i64>) -> Result<()> {
        self.tx.set_timer(tool, inputs, at, every)
    }
}

/// Context passed to an Actor call (`ctx`).
pub struct ActorContext<'a, 'b> {
    pub id: &'a ActorId,
    pub storage: ActorStorage<'a, 'b>,
}

/// Hosts live Actors on this server, backed by `DatabaseStorage` leases and alarms.
pub struct ActorHost {
    pub server: String,
    pub data_dir: PathBuf,
    pub bucket: Arc<dyn BucketStore>,
    actors: Mutex<HashMap<ActorId, DatabaseStorage>>,
}

impl ActorHost {
    pub fn new(server: impl Into<String>, data_dir: impl Into<PathBuf>, bucket: Arc<dyn BucketStore>) -> Self {
        Self {
            server: server.into(),
            data_dir: data_dir.into(),
            bucket,
            actors: Mutex::new(HashMap::new()),
        }
    }

    fn ensure_open(&self, id: &ActorId, codec: &Arc<dyn BlobCodec>) -> std::result::Result<(), StorageError> {
        let mut map = self.actors.lock().unwrap();
        if map.contains_key(id) {
            return Ok(());
        }
        let db = id.database_id();
        let folder = self.data_dir.join(format!("{}_{}", id.key.replace('/', "_"), id.app));
        let storage = DatabaseStorage::open(
            self.server.clone(),
            db.prefix,
            db.alarm_prefix,
            folder,
            Arc::clone(&self.bucket),
            Arc::clone(codec),
            true,
        )?;
        map.insert(id.clone(), storage);
        Ok(())
    }

    /// Runs a handler (`query` or `mutation`) against `id` inside a logged SQLite transaction.
    pub fn call<T, F>(
        &self,
        id: &ActorId,
        codec: Option<Arc<dyn BlobCodec>>,
        schema: &[&str],
        consistency: ReadConsistency,
        mut handler: F,
    ) -> std::result::Result<(T, u64), StorageError>
    where
        F: FnMut(&mut ActorContext<'_, '_>) -> Result<T>,
    {
        let codec: Arc<dyn BlobCodec> = codec.unwrap_or_else(|| Arc::new(PlainCodec));
        self.ensure_open(id, &codec)?;
        let mut map = self.actors.lock().unwrap();
        let storage = map.get_mut(id).unwrap();
        let res = storage.transaction(&codec, schema, consistency, |tx| {
            // Re-borrow `tx` for `ActorContext`.
            let mut ctx = ActorContext { id, storage: ActorStorage { tx } };
            handler(&mut ctx)
        });
        if matches!(res, Err(StorageError::HeldBy(_) | StorageError::CodecChanged)) {
            map.remove(id);
        }
        res
    }

    /// Checks and fires due alarms and scheduled jobs on the holder at `now`,
    /// atomically marking each as fired in the database before invoking `on_alarm`, then reconciling bucket markers.
    pub fn tick_alarms<F>(
        &self,
        id: &ActorId,
        codec: Option<Arc<dyn BlobCodec>>,
        jobs: &[ScheduledJob],
        now: i64,
        mut on_alarm: F,
    ) -> std::result::Result<Vec<DueItem>, StorageError>
    where
        F: FnMut(&DueItem) -> Result<()>,
    {
        let codec: Arc<dyn BlobCodec> = codec.unwrap_or_else(|| Arc::new(PlainCodec));
        self.ensure_open(id, &codec)?;
        let due = {
            let mut map = self.actors.lock().unwrap();
            let storage = map.get_mut(id).unwrap();
            storage.take_due_alarms(&codec, jobs, now)?
        };
        for item in &due {
            on_alarm(item)?;
        }
        {
            let mut map = self.actors.lock().unwrap();
            if let Some(storage) = map.get_mut(id) {
                storage.reconcile_alarms(&codec)?;
            }
        }
        Ok(due)
    }

    /// Cleanly closes and hands on all actors held by this host (keeping local copies for fast restart).
    pub fn shutdown(&self, keep_copies: bool) {
        let mut map = self.actors.lock().unwrap();
        for (_, mut storage) in map.drain() {
            let _ = storage.hand_on(keep_copies);
        }
    }
}
