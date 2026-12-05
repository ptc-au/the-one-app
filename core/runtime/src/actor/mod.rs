//! The Actors this server holds, each a database with SQLite storage (`ctx.storage.sql`, `setAlarm`, `alarm()`),
//! held by one server of the network at a time (`database::lease`). A call for one another server holds is
//! answered `HeldBy` that server, for the caller to pass on; where that server doesn't answer, `take_over`.
use crate::database::bucket::{BlobCodec, BucketStore};
use crate::database::lease::Seen;
use crate::database::storage::{DatabaseStorage, Held, Place, SqlTx, StorageError};
use anyhow::Result;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// An Actor instance: an app's, for one id (a subject's data, or a name the app gives).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ActorId {
    pub app: String,
    pub key: String,
}

impl ActorId {
    pub fn new(app: impl Into<String>, key: impl Into<String>) -> Self {
        Self { app: app.into(), key: key.into() }
    }
}

/// The Actors on this server: for each, who holds it as this server last read its log (`None`: not read yet).
pub struct ActorHost {
    pub server: String,
    pub data_dir: PathBuf,
    pub bucket: Arc<dyn BucketStore>,
    slots: Mutex<HashMap<ActorId, Arc<Mutex<Option<Held>>>>>,
}

impl ActorHost {
    pub fn new(server: impl Into<String>, data_dir: impl Into<PathBuf>, bucket: Arc<dyn BucketStore>) -> Self {
        Self { server: server.into(), data_dir: data_dir.into(), bucket, slots: Mutex::default() }
    }

    fn place(&self, id: &ActorId) -> Place {
        let key = id.key.trim_end_matches('/');
        Place {
            server: self.server.clone(),
            prefix: format!("{key}/own/{}/", id.app),
            alarm_prefix: format!("{key}/alarms/{}/", id.app),
            folder: self.data_dir.join(format!("{}_{}", key.replace('/', "_"), id.app)),
            bucket: Arc::clone(&self.bucket),
        }
    }

    fn slot(&self, id: &ActorId) -> Arc<Mutex<Option<Held>>> {
        Arc::clone(self.slots.lock().unwrap().entry(id.clone()).or_default())
    }

    /// Runs `work` on `id`'s database where this server holds it, opening it (and taking its lease where it's
    /// free) first. One that's lost the lease, or must be opened under other keys, is closed.
    fn holding<R>(
        &self,
        id: &ActorId,
        codec: &Arc<dyn BlobCodec>,
        work: impl FnOnce(&mut DatabaseStorage) -> std::result::Result<R, StorageError>,
    ) -> std::result::Result<R, StorageError> {
        let slot = self.slot(id);
        let mut slot = slot.lock().unwrap();
        if slot.is_none() {
            *slot = Some(DatabaseStorage::open(self.place(id), Arc::clone(codec), true)?);
        }
        let storage = match slot.as_mut().expect("opened") {
            Held::Here(storage) => storage,
            Held::By { holder, .. } => return Err(StorageError::HeldBy(holder.clone())),
        };
        let done = work(storage);
        if matches!(done, Err(StorageError::HeldBy(_) | StorageError::CodecChanged | StorageError::Ambiguous)) {
            *slot = None;
        }
        done
    }

    /// Runs `handler` on `id`'s database in one transaction. Gives what it returned and the log's entry it's
    /// answered as of, which the caller says it has `seen` in its next call.
    pub fn call<T>(
        &self,
        id: &ActorId,
        codec: &Arc<dyn BlobCodec>,
        schema: &[&str],
        seen: Seen,
        handler: impl FnMut(&mut SqlTx<'_>) -> Result<T>,
    ) -> std::result::Result<(T, u64), StorageError> {
        self.holding(id, codec, |storage| storage.transaction(codec, schema, seen, handler))
    }

    /// Takes `id`'s lease from the server holding it, which didn't run a call passed to it, unless that server is
    /// still `connected` to others (so it's this one that's cut off).
    pub fn take_over(&self, id: &ActorId, codec: &Arc<dyn BlobCodec>, connected: bool) -> std::result::Result<(), StorageError> {
        let slot = self.slot(id);
        let mut slot = slot.lock().unwrap();
        if let Some(Held::By { holder, number }) = slot.take() {
            *slot = Some(DatabaseStorage::take_over(self.place(id), Arc::clone(codec), holder, number, connected)?);
        }
        Ok(())
    }

    /// Looks at the log of each database this server holds, as it does now and then, so one whose lease another
    /// server took stops answering reads from its copy.
    pub fn renew(&self) {
        let slots: Vec<_> = self.slots.lock().unwrap().values().cloned().collect();
        for slot in slots {
            let mut slot = slot.lock().unwrap();
            if let Some(Held::Here(storage)) = &mut *slot
                && let Err(StorageError::HeldBy(_)) = storage.renew()
            {
                *slot = None;
            }
        }
    }

    /// Clears `id`'s alarm where it's due by `now` and runs `alarm` with its time: once, on this server, as the
    /// log fences it. Then leaves a marker in the bucket for the next one.
    pub fn alarm(
        &self,
        id: &ActorId,
        codec: &Arc<dyn BlobCodec>,
        now: i64,
        alarm: impl FnOnce(i64) -> Result<()>,
    ) -> std::result::Result<(), StorageError> {
        if let Some(at) = self.holding(id, codec, |storage| storage.take_due_alarm(now))? {
            alarm(at)?;
        }
        self.holding(id, codec, DatabaseStorage::reconcile_alarms)
    }

    /// Stops holding every database, keeping each copy: handing each lease on, unless this server's next build
    /// takes over by the same key (`returning`).
    pub fn stop(&self, returning: bool) {
        for (_, slot) in self.slots.lock().unwrap().drain() {
            if let Some(Held::Here(storage)) = slot.lock().unwrap().take() {
                storage.stop(returning);
            }
        }
    }
}
