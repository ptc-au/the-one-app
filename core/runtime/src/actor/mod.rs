//! The Actors this server holds, each a database with SQLite storage (`ctx.storage.sql`, `setAlarm`, `alarm()`),
//! held by one server of the network at a time (`database::lease`): the network's active one, which the edge names
//! (`core/edge/relay/holder.ts`). It takes a database's lease over from whoever held it, as the log's entry number
//! fences what that one writes late; a server that isn't active takes no calls (`serve::Server::refused`), so only
//! its own housekeeping finds a database another holds, `HeldBy`.
use crate::database::bucket::{BucketStore, Codec};
use crate::database::lease::Seen;
use crate::database::storage::{DatabaseStorage, Held, Place, SqlTx, StorageError};
use anyhow::Result;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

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

/// Where every database's alarm markers are, `alarms/<app>/<key>/<due>-<id>`, so one listing finds every one due.
const ALARMS: &str = "alarms/";

/// The databases this server held as it stopped for its next build, in its folder of databases (`stop`).
const HELD: &str = "held.json";

/// The Actors on this server: for each, who holds it as this server last read its log (`None`: not read yet).
pub struct ActorHost {
    pub server: String,
    pub data_dir: PathBuf,
    pub bucket: Arc<dyn BucketStore>,
    slots: Mutex<HashMap<ActorId, Arc<Mutex<Option<Held>>>>>,
    /// The databases with a transaction open, a turn of JavaScript's, and whether it set the alarm: another waits.
    open: Mutex<HashMap<ActorId, bool>>,
    closed: Condvar,
    active: Mutex<Active>,
    /// The databases it held as it was made active again, which another may have held meanwhile: each looks at its log
    /// once before its copy is used.
    stale: Mutex<HashSet<ActorId>>,
    /// Alarm markers loaded from the bucket (`alarms/`) as this server became active, for databases not yet held here.
    marked: Mutex<HashMap<ActorId, i64>>,
    /// Incremented each time this server becomes active (start or takeover), so the timer lists deploys and alarms once.
    activation: AtomicU64,
}

/// Whether this server is the network's active one.
#[derive(Debug)]
enum Active {
    /// A server the edge doesn't reach through the network's tunnel, one alone in a network being built: there's no
    /// other.
    Always,
    /// One of a network's, which may be replaced: until when the edge's word that it's active lasts.
    Until(Option<Instant>),
}

impl ActorHost {
    /// The Actors of `server`, which may be `replaced` by another of the network's servers, or is the only one.
    pub fn new(server: impl Into<String>, data_dir: impl Into<PathBuf>, bucket: Arc<dyn BucketStore>, replaced: bool) -> Self {
        Self {
            server: server.into(),
            data_dir: data_dir.into(),
            bucket,
            slots: Mutex::default(),
            open: Mutex::default(),
            closed: Condvar::new(),
            active: Mutex::new(if replaced { Active::Until(None) } else { Active::Always }),
            stale: Mutex::default(),
            marked: Mutex::default(),
            activation: AtomicU64::new(if replaced { 0 } else { 1 }),
        }
    }

    /// Whether this server is the network's active one now, which holds its databases and runs its calls.
    pub fn active(&self) -> bool {
        match *self.active.lock().unwrap() {
            Active::Always => true,
            Active::Until(until) => until.is_some_and(|until| Instant::now() < until),
        }
    }

    /// How many times this server has become active (1 at start when alone; 0 until the edge names it active otherwise).
    pub fn activation(&self) -> u64 {
        self.activation.load(Ordering::SeqCst)
    }

    /// Marks every held database as needing a log check and advances `activation` so the timer lists deploys and alarms once.
    pub fn mark_activation(&self) {
        self.stale.lock().unwrap().extend(self.slots.lock().unwrap().keys().cloned());
        self.activation.fetch_add(1, Ordering::SeqCst);
    }

    /// The edge said this server is active till `until` (`serve::presence`), or it isn't (`None`).
    pub fn active_until(&self, until: Option<Instant>) {
        if let Active::Until(was) = &mut *self.active.lock().unwrap() {
            let now = Instant::now();
            if !was.is_some_and(|was| now < was) && until.is_some_and(|until| now < until) {
                self.mark_activation();
            }
            *was = until;
        }
    }

    fn place(&self, id: &ActorId) -> Place {
        let key = id.key.trim_end_matches('/');
        Place {
            server: self.server.clone(),
            prefix: format!("{key}/own/{}/", id.app),
            alarm_prefix: format!("{ALARMS}{}/{key}/", id.app),
            folder: self.data_dir.join(format!("{}_{}", key.replace('/', "_"), id.app)),
            bucket: Arc::clone(&self.bucket),
        }
    }

    fn slot(&self, id: &ActorId) -> Arc<Mutex<Option<Held>>> {
        Arc::clone(self.slots.lock().unwrap().entry(id.clone()).or_default())
    }

    /// Runs `work` on `id`'s database where this server holds it, opening it (and taking its lease where it's free, or
    /// from whoever holds it where this server is the active one) first. One that's lost the lease, or must be opened
    /// under other keys, is closed.
    fn holding<R>(
        &self,
        id: &ActorId,
        codec: &Codec,
        work: impl FnOnce(&mut DatabaseStorage) -> std::result::Result<R, StorageError>,
    ) -> std::result::Result<R, StorageError> {
        let stale = self.stale.lock().unwrap().remove(id);
        let slot = self.slot(id);
        let mut slot = slot.lock().unwrap();
        if stale
            && let Some(Held::Here(storage)) = slot.as_mut()
            && let Err(StorageError::HeldBy(_)) = storage.renew()
        {
            *slot = None;
        }
        if slot.is_none() {
            *slot = Some(DatabaseStorage::open(self.place(id), codec.clone(), true)?);
        }
        if let Some(Held::By { holder: Some(holder), number }) = slot.as_ref()
            && self.active()
        {
            *slot = Some(DatabaseStorage::take_over(self.place(id), codec.clone(), Some(holder.clone()), *number, false)?);
        }
        let storage = match slot.as_mut().expect("opened") {
            Held::Here(storage) => storage,
            Held::By { holder, .. } => return Err(StorageError::HeldBy(holder.clone())),
        };
        self.marked.lock().unwrap().remove(id);
        let done = work(storage);
        if matches!(done, Err(StorageError::HeldBy(_) | StorageError::CodecChanged | StorageError::Ambiguous)) {
            if matches!(done, Err(StorageError::CodecChanged | StorageError::Ambiguous))
                && let Some(Held::Here(storage)) = slot.as_ref()
                && let Some(at) = storage.alarm_at()
            {
                self.marked.lock().unwrap().entry(id.clone()).and_modify(|e| *e = (*e).min(at)).or_insert(at);
            }
            *slot = None;
        }
        done
    }

    /// Runs `handler` on `id`'s database in one transaction. Gives what it returned and the log's entry it's
    /// answered as of, which the caller says it has `seen` in its next call.
    pub fn call<T>(
        &self,
        id: &ActorId,
        codec: &Codec,
        schema: &[&str],
        seen: Seen,
        handler: impl FnMut(&mut SqlTx<'_>) -> Result<T>,
    ) -> std::result::Result<(T, u64), StorageError> {
        self.holding(id, codec, |storage| storage.transaction(codec, schema, seen, handler))
    }

    /// Opens a transaction in `id`'s database, for a turn of JavaScript's (`ctx.storage`): one at a time, so a turn
    /// on another thread waits until this one's commits. It ends with `commit` or `rollback`.
    pub fn begin(&self, id: &ActorId, codec: &Codec, schema: &[&str]) -> std::result::Result<(), StorageError> {
        {
            let mut open = self.open.lock().unwrap();
            while open.contains_key(id) {
                open = self.closed.wait(open).unwrap();
            }
            open.insert(id.clone(), false);
        }
        let begun = self.holding(id, codec, |storage| storage.begin(codec, schema, Seen::Any));
        if begun.is_err() {
            self.close(id);
        }
        begun
    }

    /// `ctx.storage.sql.exec` in `id`'s open transaction: the rows, and how many it wrote.
    pub fn exec(
        &self,
        id: &ActorId,
        sql: &str,
        params: &[Value],
        reading: bool,
    ) -> Result<(Vec<Map<String, Value>>, u64)> {
        self.with_tx(id, |tx| {
            let rows = tx.exec(sql, params, reading)?;
            Ok((rows, tx.written()))
        })
    }

    /// `ctx.storage.getAlarm()`, or with `set`, `setAlarm(at)` (`deleteAlarm()` with `None`), in `id`'s open
    /// transaction.
    pub fn alarm_op(&self, id: &ActorId, set: Option<Option<i64>>) -> Result<Option<i64>> {
        if set.is_some() {
            self.open.lock().unwrap().insert(id.clone(), true);
        }
        self.with_tx(id, |tx| match set {
            Some(at) => tx.set_alarm(at).map(|()| at),
            None => tx.get_alarm(),
        })
    }

    fn with_tx<R>(&self, id: &ActorId, f: impl FnOnce(&mut SqlTx<'_>) -> Result<R>) -> Result<R> {
        let slot = self.slot(id);
        let slot = slot.lock().unwrap();
        match &*slot {
            Some(Held::Here(storage)) => f(&mut storage.tx()?),
            _ => anyhow::bail!("the database isn't open here"),
        }
    }

    /// Commits `id`'s open transaction once what it changed is logged.
    pub fn commit(&self, id: &ActorId) -> std::result::Result<u64, StorageError> {
        let alarm_set = self.open.lock().unwrap().get(id).copied().unwrap_or(false);
        let slot = self.slot(id);
        let committed = {
            let mut slot = slot.lock().unwrap();
            let done = match slot.as_mut() {
                Some(Held::Here(storage)) => storage.commit(alarm_set),
                _ => Err(StorageError::HeldBy(None)),
            };
            if matches!(done, Err(StorageError::HeldBy(_) | StorageError::Ambiguous)) {
                *slot = None;
            }
            done
        };
        self.close(id);
        committed
    }

    /// Throws away what `id`'s open transaction did.
    pub fn rollback(&self, id: &ActorId) {
        if let Some(Held::Here(storage)) = self.slot(id).lock().unwrap().as_mut() {
            storage.rollback();
        }
        self.close(id);
    }

    fn close(&self, id: &ActorId) {
        self.open.lock().unwrap().remove(id);
        self.closed.notify_all();
    }

    /// The databases this server holds now.
    pub fn held(&self) -> Vec<ActorId> {
        self.slots
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| matches!(&*s.lock().unwrap(), Some(Held::Here(_))))
            .map(|(id, _)| id.clone())
            .collect()
    }

    /// Stops holding each database of `owner`'s (its own, or one under its name), handing each lease on and leaving no
    /// copy here, as everything of theirs moves to another name (`Server::rename`).
    pub fn release(&self, owner: &str) {
        let mut slots = self.slots.lock().unwrap();
        let theirs: Vec<ActorId> = slots
            .keys()
            .filter(|id| id.key.trim_end_matches('/') == owner || id.key.starts_with(&format!("{owner}/")))
            .cloned()
            .collect();
        for id in theirs {
            if let Some(slot) = slots.remove(&id)
                && let Some(Held::Here(storage)) = slot.lock().unwrap().take()
            {
                storage.stop(false);
            }
            let _ = std::fs::remove_dir_all(self.place(&id).folder);
        }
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

    /// The alarm of each database this server holds, plus any unheld alarm markers loaded from the bucket (`load_marked`).
    pub fn alarms(&self) -> Vec<(ActorId, i64)> {
        let mut due: HashMap<ActorId, i64> = self.marked.lock().unwrap().clone();
        let stale = self.stale.lock().unwrap().clone();
        let slots: Vec<_> = self.slots.lock().unwrap().iter().map(|(id, slot)| (id.clone(), slot.clone())).collect();
        for (id, slot) in slots {
            if stale.contains(&id) {
                continue;
            }
            if let Some(Held::Here(storage)) = &*slot.lock().unwrap()
                && let Some(at) = storage.alarm_at()
            {
                due.entry(id).and_modify(|e| *e = (*e).min(at)).or_insert(at);
            }
        }
        due.into_iter().collect()
    }

    /// Lists `alarms/` in the bucket once and keeps each database's earliest marker in memory until it is opened here.
    pub fn load_marked(&self) -> Result<()> {
        let mut found: HashMap<ActorId, i64> = HashMap::new();
        for k in self.bucket.list(ALARMS)? {
            let Some((app, rest)) = k.strip_prefix(ALARMS).and_then(|r| r.split_once('/')) else { continue };
            let Some((key, marker)) = rest.rsplit_once('/') else { continue };
            let Some(at) = marker.split('-').next().and_then(|s| s.parse::<i64>().ok()) else { continue };
            let id = ActorId::new(app, key);
            found.entry(id).and_modify(|e| *e = (*e).min(at)).or_insert(at);
        }
        let stale = self.stale.lock().unwrap().clone();
        let fresh_held: HashSet<ActorId> = self.held().into_iter().filter(|id| !stale.contains(id)).collect();
        found.retain(|id, _| !fresh_held.contains(id));
        *self.marked.lock().unwrap() = found;
        Ok(())
    }

    /// Pushes back an unheld marker's retry time when opening its database failed before it could be held.
    pub fn defer_marked(&self, id: &ActorId, at: i64) {
        if let Some(due) = self.marked.lock().unwrap().get_mut(id) {
            *due = (*due).max(at);
        }
    }

    /// Clears `id`'s alarm where it's due by `now` and runs `alarm` with its time: once, on this server, as the
    /// log fences it. Then leaves a marker in the bucket for the next one.
    pub fn alarm(
        &self,
        id: &ActorId,
        codec: &Codec,
        now: i64,
        alarm: impl FnOnce(i64) -> Result<()>,
    ) -> std::result::Result<(), StorageError> {
        if let Some(at) = self.holding(id, codec, |storage| storage.take_due_alarm(now))? {
            alarm(at)?;
        }
        self.holding(id, codec, DatabaseStorage::reconcile_alarms)
    }

    /// Stops holding every database, keeping each copy: handing each lease on, unless this server's next build
    /// takes over by the same key (`returning`), which then opens each again as it starts (`held_before`).
    pub fn stop(&self, returning: bool) {
        let mut held = Vec::new();
        for (id, slot) in self.slots.lock().unwrap().drain() {
            if let Some(Held::Here(storage)) = slot.lock().unwrap().take() {
                storage.stop(returning);
                held.push((id.app, id.key));
            }
        }
        if returning {
            let _ = std::fs::write(self.data_dir.join(HELD), serde_json::to_vec(&held).unwrap_or_default());
        }
    }

    /// The databases this server held as its last build stopped (`stop`), said once.
    pub fn held_before(&self) -> Vec<ActorId> {
        let path = self.data_dir.join(HELD);
        let held: Vec<(String, String)> =
            std::fs::read(&path).ok().and_then(|held| serde_json::from_slice(&held).ok()).unwrap_or_default();
        let _ = std::fs::remove_file(&path);
        held.into_iter().map(|(app, key)| ActorId::new(app, key)).collect()
    }

    /// Opens `id`'s database where this server holds it, or may take it, before a call needs it.
    pub fn open(&self, id: &ActorId, codec: &Codec) -> std::result::Result<(), StorageError> {
        self.holding(id, codec, |_| Ok(()))
    }
}
