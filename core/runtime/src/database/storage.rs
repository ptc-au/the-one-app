//! SQLite + bucket-backed storage for a database Actor (`Database.Log`, `Database.Lease`, `Database.Timers`).
//!
//! - On open, reads the log's end from the newest snapshot (or kept local copy), never numbering from 1.
//! - Answers writes only after their CBOR+zstd (and optionally encrypted) log entry lands conditionally in the bucket
//!   and is verified against `log/floor`.
//! - Takes zstd-compressed snapshots when `logged >= pages && logged >= 64` (running `VACUUM` first if bloated),
//!   raises `log/floor` via CAS, and trims old snapshots and log entries.
//! - Persists Durable Object alarms (`set_alarm`/`get_alarm`/`delete_alarm`) and scheduled jobs in SQLite with
//!   bucket alarm markers via `timers::check_armed` / `timers::reconcile_plan` / `timers::due_at`.
use crate::database::bucket::{BlobCodec, BucketStore, WriteStatus};
use crate::database::format::{
    LogEntry, decode_snapshot, encode_snapshot, floor_key, log_key, parse_numbered_key, snapshot_key,
};
use crate::database::lease::{
    self, CaughtUp, EntryMeta, Found, KeyDecision, NextEntry, ReadConsistency, ReadPlan, SNAPSHOT_LEAST_PAGES,
};
use crate::database::timers::{self, ArmedDecision, DueItem, ScheduledJob, Timer};
use anyhow::{Context, Result, anyhow, bail};
use rusqlite::types::{Value as SqlVal, ValueRef};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const TIMERS_DDL: &str = "create table if not exists database_timers (job text primary key, tool text not null, inputs text not null, at integer not null, every integer) without rowid";
const ALARM_DDL: &str = "create table if not exists database_alarm (id integer primary key, armed integer, epoch integer not null)";
const SCHEDULED_DDL: &str = "create table if not exists database_scheduled (job text primary key, fired integer not null) without rowid";
const DEFAULT_ALARM_JOB: &str = "__actor_alarm__";

/// Outcome of opening or transacting on a database.
#[derive(Debug)]
pub enum StorageError {
    /// Another server holds the lease.
    HeldBy(Option<String>),
    /// The call brought an incompatible codec (e.g. Plain vs Encrypted); reopen under the new codec.
    CodecChanged,
    /// The write timed out or bucket failed after local commit; outcome is unknown until log is re-read.
    Ambiguous(String),
    /// Bucket or local SQLite failure.
    Other(anyhow::Error),
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HeldBy(Some(s)) => write!(f, "lease held by {s}"),
            Self::HeldBy(None) => write!(f, "lease held by nobody"),
            Self::CodecChanged => write!(f, "codec changed"),
            Self::Ambiguous(m) => write!(f, "ambiguous write: {m}"),
            Self::Other(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for StorageError {}

impl From<anyhow::Error> for StorageError {
    fn from(e: anyhow::Error) -> Self {
        Self::Other(e)
    }
}

/// A live SQLite handle inside a transaction (`ctx.storage.sql`).
pub struct SqlTx<'a> {
    conn: &'a rusqlite::Connection,
    timers_touched: bool,
}

impl<'a> SqlTx<'a> {
    /// Executes one SQL statement with positional `?` parameters and returns rows as JSON objects.
    pub fn exec(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Map<String, Value>>> {
        let sql_params: Vec<SqlVal> = params
            .iter()
            .map(|v| match v {
                Value::Null => SqlVal::Null,
                Value::Bool(b) => SqlVal::Integer(*b as i64),
                Value::Number(n) => n
                    .as_i64()
                    .map(SqlVal::Integer)
                    .unwrap_or_else(|| SqlVal::Real(n.as_f64().unwrap_or_default())),
                Value::String(s) => SqlVal::Text(s.clone()),
                other => SqlVal::Text(other.to_string()),
            })
            .collect();

        let mut stmt = self.conn.prepare_cached(sql).with_context(|| format!("prepare SQL: {sql}"))?;
        let names: Vec<String> = stmt.column_names().map(|n| n.to_string()).collect();
        let mut rows = stmt.query(rusqlite::params_from_iter(sql_params))?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let mut obj = Map::new();
            for (i, name) in names.iter().enumerate() {
                let val = match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => json!(n),
                    ValueRef::Real(r) => json!(r),
                    ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
                    ValueRef::Blob(b) => json!(b),
                };
                obj.insert(name.clone(), val);
            }
            out.push(obj);
        }
        Ok(out)
    }

    /// Sets or updates a named timer inside this transaction (`at: None` deletes it).
    pub fn set_timer(&mut self, tool: &str, inputs: &Value, at: Option<i64>, every: Option<i64>) -> Result<()> {
        let inputs_str = serde_json::to_string(inputs)?;
        let job = format!("{tool} {inputs_str}");
        self.conn.execute_batch(TIMERS_DDL)?;
        match at {
            Some(due) => {
                self.conn.execute(
                    "insert into database_timers (job, tool, inputs, at, every) values (?1, ?2, ?3, ?4, ?5)
                     on conflict (job) do update set at = excluded.at, every = excluded.every",
                    rusqlite::params![job, tool, inputs_str, due, every],
                )?;
            }
            None => {
                self.conn.execute("delete from database_timers where job = ?1", rusqlite::params![job])?;
            }
        }
        self.timers_touched = true;
        Ok(())
    }

    /// Durable Object `ctx.storage.setAlarm(scheduledTime)`.
    pub fn set_alarm(&mut self, scheduled_time: i64) -> Result<()> {
        self.conn.execute_batch(TIMERS_DDL)?;
        self.conn.execute(
            "insert into database_timers (job, tool, inputs, at, every) values (?1, 'alarm', '{}', ?2, null)
             on conflict (job) do update set at = excluded.at, every = null",
            rusqlite::params![DEFAULT_ALARM_JOB, scheduled_time],
        )?;
        self.timers_touched = true;
        Ok(())
    }

    /// Durable Object `ctx.storage.getAlarm()`.
    pub fn get_alarm(&mut self) -> Result<Option<i64>> {
        self.conn.execute_batch(TIMERS_DDL)?;
        let mut stmt = self.conn.prepare_cached("select at from database_timers where job = ?1")?;
        let mut rows = stmt.query(rusqlite::params![DEFAULT_ALARM_JOB])?;
        Ok(rows.next()?.map(|r| r.get(0)).transpose()?)
    }

    /// Durable Object `ctx.storage.deleteAlarm()`.
    pub fn delete_alarm(&mut self) -> Result<()> {
        self.conn.execute_batch(TIMERS_DDL)?;
        self.conn.execute("delete from database_timers where job = ?1", rusqlite::params![DEFAULT_ALARM_JOB])?;
        self.timers_touched = true;
        Ok(())
    }
}

/// Bucket-backed SQLite database held by one server under its lease.
pub struct DatabaseStorage {
    pub server: String,
    pub prefix: String,
    pub alarm_prefix: String,
    pub folder: PathBuf,
    pub bucket: Arc<dyn BucketStore>,
    pub codec: Arc<dyn BlobCodec>,
    writer: Option<rusqlite::Connection>,
    reader: Option<rusqlite::Connection>,
    pub number: u64,
    pub logged: u64,
    pub pages: u64,
}

impl DatabaseStorage {
    /// Opens a database from the bucket, reading the log's end from the newest snapshot or kept local copy,
    /// claiming the lease if free and `takes` is true, or returning `StorageError::HeldBy(holder)`.
    pub fn open(
        server: impl Into<String>,
        prefix: impl Into<String>,
        alarm_prefix: impl Into<String>,
        folder: impl Into<PathBuf>,
        bucket: Arc<dyn BucketStore>,
        codec: Arc<dyn BlobCodec>,
        takes: bool,
    ) -> std::result::Result<Self, StorageError> {
        let mut s = Self {
            server: server.into(),
            prefix: prefix.into(),
            alarm_prefix: alarm_prefix.into(),
            folder: folder.into(),
            bucket,
            codec,
            writer: None,
            reader: None,
            number: 0,
            logged: 0,
            pages: 0,
        };
        s.catch_up_and_open(takes)?;
        Ok(s)
    }

    fn copy_path(&self) -> PathBuf {
        self.folder.join("copy.sqlite")
    }

    fn kept_path(&self, number: u64, logged: u64) -> PathBuf {
        self.folder.join(format!("kept-{number}-{logged}.sqlite"))
    }

    fn find_kept(&self) -> Option<(u64, u64)> {
        let rd = fs::read_dir(&self.folder).ok()?;
        let mut best: Option<(u64, u64)> = None;
        for entry in rd.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let Some(stem) = name.strip_prefix("kept-").and_then(|s| s.strip_suffix(".sqlite")) else { continue };
            let mut parts = stem.split('-');
            if let (Some(n), Some(l), None) = (
                parts.next().and_then(|x| x.parse::<u64>().ok()),
                parts.next().and_then(|x| x.parse::<u64>().ok()),
                parts.next(),
            ) && best.is_none_or(|b| (n, l) > b)
            {
                best = Some((n, l));
            }
        }
        best
    }

    /// Reads `log/floor` from the bucket (`0` if absent).
    pub fn floor(&self) -> Result<u64> {
        match self.bucket.read(&floor_key(&self.prefix))? {
            Some((bytes, _)) => Ok(std::str::from_utf8(&bytes)?.trim().parse::<u64>()?),
            None => Ok(0),
        }
    }

    /// Newest snapshot number in the bucket, or `0` if none.
    pub fn newest_snapshot(&self) -> Result<u64> {
        let list = self.bucket.list(&format!("{}snapshot/", self.prefix))?;
        Ok(list.last().and_then(|k| parse_numbered_key(k)).unwrap_or(0))
    }

    /// Reads and decodes one log entry (`None` if absent).
    pub fn read_entry(&self, number: u64, codec: &dyn BlobCodec) -> Result<Option<LogEntry>> {
        let Some((raw, _)) = self.bucket.read(&log_key(&self.prefix, number))? else {
            return Ok(None);
        };
        let plain = codec.open(&raw)?;
        Ok(Some(LogEntry::decode(&plain)?))
    }

    /// Reads all log entries strictly after `from`, verifying against `log/floor`.
    /// Returns `Ok(None)` if compaction moved past `from` (`:gone`).
    pub fn read_since(&self, from: u64, codec: &dyn BlobCodec) -> Result<Option<Vec<LogEntry>>> {
        let mut entries = Vec::new();
        let mut n = from + 1;
        while let Some(e) = self.read_entry(n, codec)? {
            entries.push(e);
            n += 1;
        }
        if lease::gone(from + entries.len() as u64 + 1, self.floor()?) {
            return Ok(None);
        }
        Ok(Some(entries))
    }

    /// Reads the entry at `number + 1`, returning `NextEntry`.
    pub fn read_next(&self, number: u64, codec: &dyn BlobCodec) -> NextEntry {
        match self.read_entry(number + 1, codec) {
            Ok(Some(e)) => NextEntry::Entry(EntryMeta { server: e.server }),
            Ok(None) => match self.floor() {
                Ok(fl) if lease::gone(number + 1, fl) => NextEntry::Gone,
                Ok(_) => NextEntry::Free,
                Err(_) => NextEntry::Unreached,
            },
            Err(_) => NextEntry::Unreached,
        }
    }

    /// Conditionally writes `entry` at `number` and verifies `number >= floor`.
    fn write_entry(&self, number: u64, entry: &LogEntry, codec: &dyn BlobCodec) -> Result<lease::WriteOutcome> {
        let encoded = entry.encode()?;
        let sealed = codec.seal(&encoded)?;
        match self.bucket.write_if_absent(&log_key(&self.prefix, number), &sealed)? {
            WriteStatus::Exists => Ok(lease::WriteOutcome::Exists),
            WriteStatus::Ok => {
                if lease::gone(number, self.floor()?) {
                    Ok(lease::WriteOutcome::Gone)
                } else {
                    Ok(lease::WriteOutcome::Ok)
                }
            }
        }
    }

    fn catch_up_and_open(&mut self, takes: bool) -> std::result::Result<(), StorageError> {
        loop {
            let kept = self.find_kept();
            let snap = self.newest_snapshot()?;
            let from = lease::from(kept.map(|(n, _)| n), snap);
            let use_kept = kept.filter(|(n, _)| *n == from);

            let Some(mut entries) = self.read_since(from, self.codec.as_ref())? else {
                continue;
            };

            let last_entry = if let Some(last) = entries.last() {
                Some(EntryMeta { server: last.server.clone() })
            } else if from > 0 {
                match self.read_entry(from, self.codec.as_ref())? {
                    Some(e) => Some(EntryMeta { server: e.server }),
                    None => {
                        if use_kept.is_some() {
                            // Kept copy is from a log that was replaced/restored older than it.
                            let _ = fs::remove_dir_all(&self.folder);
                            continue;
                        }
                        None
                    }
                }
            } else {
                None
            };

            let end_number = from + entries.len() as u64;
            match lease::found(last_entry.as_ref(), &self.server, takes) {
                Found::Follow(holder) => {
                    self.number = end_number;
                    return Err(StorageError::HeldBy(holder));
                }
                Found::Take => {
                    let claim = LogEntry::lease(Some(self.server.clone()));
                    match self.write_entry(end_number + 1, &claim, self.codec.as_ref())? {
                        lease::WriteOutcome::Ok => {
                            entries.push(claim);
                            self.number = end_number + 1;
                        }
                        lease::WriteOutcome::Exists | lease::WriteOutcome::Gone => continue,
                        lease::WriteOutcome::Unreached => {
                            return Err(StorageError::Other(anyhow!("bucket unreached while claiming lease")));
                        }
                    }
                }
                Found::Hold => {
                    self.number = end_number;
                }
            }

            // Restore local SQLite file from kept copy or snapshot, then replay entries.
            fs::create_dir_all(&self.folder).context("create database folder")?;
            let copy = self.copy_path();
            let base_logged = if let Some((kn, kl)) = use_kept {
                let claimed = self.folder.join("copy.sqlite.kept");
                if fs::rename(self.kept_path(kn, kl), &claimed).is_err() {
                    continue;
                }
                for entry in fs::read_dir(&self.folder).context("read db folder")?.flatten() {
                    if entry.path() != claimed {
                        let _ = fs::remove_file(entry.path());
                    }
                }
                fs::rename(&claimed, &copy).context("activate kept copy")?;
                apply_entries(&entries, &copy)?;
                kl
            } else {
                let _ = fs::remove_dir_all(&self.folder);
                fs::create_dir_all(&self.folder).context("recreate database folder")?;
                if from > 0 {
                    let Some((raw_snap, _)) = self.bucket.read(&snapshot_key(&self.prefix, from))? else {
                        // Snapshot removed while opening; retry from newer snapshot.
                        continue;
                    };
                    let plain = self.codec.open(&raw_snap)?;
                    let mut out_file = File::create(&copy).context("create copy.sqlite")?;
                    decode_snapshot(std::io::Cursor::new(plain), &mut out_file)?;
                } else {
                    File::create(&copy).context("create empty copy.sqlite")?;
                }
                apply_entries(&entries, &copy)?;
                0
            };

            let added_logged: u64 = entries.iter().map(|e| (e.pages.len() as u64).max(1)).sum();
            self.logged = base_logged + added_logged;
            let (writer, reader) = open_sqlite_pair(&copy)?;
            self.pages = writer
                .query_row("pragma page_count", [], |r| r.get::<_, i64>(0))
                .unwrap_or(0) as u64;
            self.writer = Some(writer);
            self.reader = Some(reader);
            return Ok(());
        }
    }

    /// Runs a transaction under `call_codec` with `consistency` (`ReadConsistency`),
    /// running any new `schema` migrations (`pragma user_version`), logging changed WAL pages to the bucket
    /// before returning, and handling Durable Object / database timer alarm arming (`Timers.transaction`).
    pub fn transaction<T, F>(
        &mut self,
        call_codec: &Arc<dyn BlobCodec>,
        schema: &[&str],
        consistency: ReadConsistency,
        mut fun: F,
    ) -> std::result::Result<(T, u64), StorageError>
    where
        F: FnMut(&mut SqlTx<'_>) -> Result<T>,
    {
        // Per-call encryption keys (`keys.exs`): same artifact's keys run under call's keys and update held codec.
        if call_codec.descriptor() != self.codec.descriptor() {
            match lease::keys(&call_codec.descriptor(), &self.codec.descriptor()) {
                KeyDecision::Brought => self.codec = Arc::clone(call_codec),
                KeyDecision::Other => {
                    self.close(true);
                    return Err(StorageError::CodecChanged);
                }
            }
        }

        // Session / linearizable read check (`Rules.answers` + `Rules.caught_up`).
        if lease::answers(self.number, consistency) == ReadPlan::Look {
            let next = self.read_next(self.number, call_codec.as_ref());
            match lease::caught_up(&next) {
                CaughtUp::Current => {}
                CaughtUp::Lost => {
                    self.close(false);
                    return Err(StorageError::HeldBy(None));
                }
                CaughtUp::Unreached => {
                    return Err(StorageError::Other(anyhow!("bucket unreached on session check")));
                }
            }
        }

        let mut written_alarm: Option<(i64, u64)> = None;
        loop {
            let conn = self.writer.as_ref().ok_or_else(|| StorageError::Other(anyhow!("database closed")))?;
            conn.execute_batch("savepoint run").context("savepoint")?;

            let run_result: Result<(T, Option<ArmedDecision>)> = (|| {
                migrate(conn, schema)?;
                let mut tx = SqlTx { conn, timers_touched: false };
                let value = fun(&mut tx)?;
                let alarm_check = if tx.timers_touched {
                    let (first, armed, epoch) = read_alarm_state(conn)?;
                    Some(timers::check_armed(first, armed, epoch, written_alarm))
                } else {
                    None
                };
                if let Some(ArmedDecision::UpdateArmed { armed, epoch }) = alarm_check {
                    write_alarm_state(conn, Some(armed), epoch)?;
                }
                Ok((value, alarm_check))
            })();

            match run_result {
                Ok((_, Some(ArmedDecision::NeedAlarm { at, epoch }))) => {
                    let _ = conn.execute_batch("rollback to run; release run");
                    let _ = checkpoint(conn);
                    let marker_key = self.write_alarm_marker(at)?;
                    let _ = marker_key;
                    written_alarm = Some((at, epoch));
                    continue;
                }
                Ok((value, _)) => {
                    if let Err(e) = conn.execute_batch("release run") {
                        let _ = conn.execute_batch("rollback to run; release run");
                        let _ = checkpoint(conn);
                        return Err(StorageError::Other(e.into()));
                    }
                    let copy = self.copy_path();
                    if let Some((size, pages)) = changed_pages(&copy)? {
                        let page_count = pages.len() as u64;
                        let entry = LogEntry::write(self.server.clone(), size, pages);
                        match self.write_entry(self.number + 1, &entry, call_codec.as_ref()) {
                            Ok(lease::WriteOutcome::Ok) => {
                                checkpoint(conn)?;
                                self.number += 1;
                                self.logged += page_count;
                                self.pages = size as u64;
                                self.maybe_snapshot(call_codec.as_ref())?;
                            }
                            Ok(lease::WriteOutcome::Exists | lease::WriteOutcome::Gone) => {
                                self.close(false);
                                return Err(StorageError::HeldBy(None));
                            }
                            Ok(lease::WriteOutcome::Unreached) => {
                                self.close(false);
                                return Err(StorageError::Ambiguous("bucket unreached".into()));
                            }
                            Err(e) => {
                                self.close(false);
                                return Err(StorageError::Ambiguous(e.to_string()));
                            }
                        }
                    }
                    return Ok((value, self.number));
                }
                Err(e) => {
                    let _ = conn.execute_batch("rollback to run; release run");
                    let _ = checkpoint(conn);
                    return Err(StorageError::Other(e));
                }
            }
        }
    }

    /// Atomically finds and marks due alarms and scheduled jobs in one logged transaction (`Database.Timers.due`).
    pub fn take_due_alarms(
        &mut self,
        call_codec: &Arc<dyn BlobCodec>,
        jobs: &[ScheduledJob],
        now: i64,
    ) -> std::result::Result<Vec<DueItem>, StorageError> {
        let jobs = jobs.to_vec();
        let (due, _) = self.transaction(call_codec, &[], ReadConsistency::Any, move |tx| {
            tx.conn.execute_batch(TIMERS_DDL)?;
            tx.conn.execute_batch(SCHEDULED_DDL)?;

            let mut timers_map = BTreeMap::new();
            {
                let mut stmt = tx
                    .conn
                    .prepare_cached("select job, tool, inputs, at, every from database_timers")?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    let t = Timer {
                        job: r.get(0)?,
                        tool: r.get(1)?,
                        inputs: r.get(2)?,
                        at: r.get(3)?,
                        every: r.get(4)?,
                    };
                    timers_map.insert(t.job.clone(), t);
                }
            }

            let mut fired_map = BTreeMap::new();
            {
                let mut stmt = tx.conn.prepare_cached("select job, fired from database_scheduled")?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    fired_map.insert(r.get::<_, String>(0)?, r.get::<_, i64>(1)?);
                }
            }

            let due = timers::due_at(&mut timers_map, &jobs, &mut fired_map, now);

            for (job, fired) in &fired_map {
                tx.conn.execute(
                    "insert into database_scheduled (job, fired) values (?1, ?2)
                     on conflict (job) do update set fired = excluded.fired",
                    rusqlite::params![job, fired],
                )?;
            }

            // Sync updated/removed timers back to SQLite.
            tx.conn.execute("delete from database_timers", [])?;
            for t in timers_map.values() {
                tx.conn.execute(
                    "insert into database_timers (job, tool, inputs, at, every) values (?1, ?2, ?3, ?4, ?5)",
                    rusqlite::params![t.job, t.tool, t.inputs, t.at, t.every],
                )?;
            }

            Ok(due)
        })?;
        Ok(due)
    }

    /// Reconciles bucket alarm markers with the database's earliest timer (`Database.Timers.reconcile`).
    pub fn reconcile_alarms(&mut self, call_codec: &Arc<dyn BlobCodec>) -> std::result::Result<(), StorageError> {
        let keys = self.bucket.list(&self.alarm_prefix)?;
        let bucket_alarms: Vec<(String, i64)> = keys
            .into_iter()
            .filter_map(|k| timers::parse_alarm_due(&self.alarm_prefix, &k).map(|due| (k, due)))
            .collect();

        let (plan, _) = self.transaction(call_codec, &[], ReadConsistency::Any, move |tx| {
            let (first, _armed, epoch) = read_alarm_state(tx.conn)?;
            let plan = timers::reconcile_plan(first, &bucket_alarms, epoch);
            if let Some((new_armed, new_epoch)) = plan.update_armed {
                write_alarm_state(tx.conn, new_armed, new_epoch)?;
            }
            Ok(plan)
        })?;

        if let Some(at) = plan.write_alarm {
            self.write_alarm_marker(at)?;
        }
        for key in plan.remove_keys {
            self.bucket.remove(&key)?;
        }
        Ok(())
    }

    fn write_alarm_marker(&self, at: i64) -> Result<String> {
        let mut rand_bytes = [0u8; 4];
        getrandom::fill(&mut rand_bytes).map_err(|e| anyhow!("random alarm id: {e}"))?;
        let key = timers::format_alarm_key(&self.alarm_prefix, at, &hex::encode(rand_bytes));
        self.bucket.write(&key, &[])?;
        Ok(key)
    }

    /// Checks if a snapshot (and optional `VACUUM`) is due; uploads zstd snapshot, keeps newest 2,
    /// raises `log/floor` via CAS, and trims old log entries (`< floor`).
    fn maybe_snapshot(&mut self, codec: &dyn BlobCodec) -> Result<()> {
        if self.logged < self.pages || self.logged < SNAPSHOT_LEAST_PAGES {
            return Ok(());
        }
        let copy = self.copy_path();
        if let Some(conn) = self.writer.as_ref() {
            let free: u64 = conn.query_row("pragma freelist_count", [], |r| r.get::<_, i64>(0)).unwrap_or(0) as u64;
            let total: u64 = conn.query_row("pragma page_count", [], |r| r.get::<_, i64>(0)).unwrap_or(0) as u64;
            if free >= SNAPSHOT_LEAST_PAGES && free * 2 >= total && conn.execute_batch("vacuum").is_ok() {
                if let Some((size, pages)) = changed_pages(&copy)? {
                    let entry = LogEntry::write(self.server.clone(), size, pages);
                    if matches!(self.write_entry(self.number + 1, &entry, codec)?, lease::WriteOutcome::Ok) {
                        checkpoint(conn)?;
                        self.number += 1;
                        self.pages = size as u64;
                    }
                }
            }
        }
        self.take_snapshot(codec)?;
        self.logged = 0;
        Ok(())
    }

    /// Uploads a zstd-compressed snapshot at `self.number`, keeps newest 2 snapshots, raises `log/floor`, and trims old logs.
    pub fn take_snapshot(&self, codec: &dyn BlobCodec) -> Result<()> {
        let copy = self.copy_path();
        let file = File::open(&copy).context("open copy for snapshot")?;
        let mut compressed = Vec::new();
        encode_snapshot(file, &mut compressed)?;
        let sealed = codec.seal(&compressed)?;
        self.bucket.write(&snapshot_key(&self.prefix, self.number), &sealed)?;

        let snaps = self.bucket.list(&format!("{}snapshot/", self.prefix))?;
        if snaps.len() > 2 {
            let older_key = &snaps[snaps.len() - 2];
            for old in &snaps[..snaps.len() - 2] {
                self.bucket.remove(old)?;
            }
            if let Some(older_num) = parse_numbered_key(older_key) {
                self.compact(older_num)?;
            }
        }
        Ok(())
    }

    /// Raises `log/floor` monotonically to `max(current, older)` via CAS, then removes `log/<n>` where `n < floor`.
    pub fn compact(&self, older: u64) -> Result<u64> {
        let floor_bytes = self.bucket.update(&floor_key(&self.prefix), &|cur| {
            let existing = cur
                .and_then(|b| std::str::from_utf8(b).ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(0);
            existing.max(older).to_string().into_bytes()
        })?;
        let floor: u64 = std::str::from_utf8(&floor_bytes)?.trim().parse()?;

        for key in self.bucket.list(&format!("{}log/", self.prefix))? {
            if let Some(n) = parse_numbered_key(&key)
                && n < floor
            {
                self.bucket.remove(&key)?;
            }
        }
        Ok(floor)
    }

    /// Hands the lease on by closing the local copy and writing `LogEntry::lease(None)` at `number + 1`.
    pub fn hand_on(&mut self, keep_copy: bool) -> Result<lease::WriteOutcome> {
        let next = self.number + 1;
        let codec = Arc::clone(&self.codec);
        self.close(keep_copy);
        self.write_entry(next, &LogEntry::lease(None), codec.as_ref())
    }

    /// Closes SQLite connections. With `keep: true`, fsyncs and renames `copy.sqlite` to `kept-<number>-<logged>.sqlite`.
    pub fn close(&mut self, keep: bool) {
        self.writer = None;
        self.reader = None;
        let copy = self.copy_path();
        if keep && copy.exists() {
            if let Ok(f) = File::open(&copy) {
                let _ = f.sync_all();
            }
            let _ = fs::rename(&copy, self.kept_path(self.number, self.logged));
        } else {
            let _ = fs::remove_dir_all(&self.folder);
        }
    }
}

fn open_sqlite_pair(path: &Path) -> Result<(rusqlite::Connection, rusqlite::Connection)> {
    let writer = rusqlite::Connection::open(path)?;
    writer.execute_batch("pragma journal_mode = wal; pragma synchronous = off; pragma wal_autocheckpoint = 0; pragma busy_timeout = 5000;")?;
    let reader = rusqlite::Connection::open(path)?;
    reader.execute_batch("pragma journal_mode = wal; pragma synchronous = off; pragma wal_autocheckpoint = 0; pragma query_only = on;")?;
    Ok((writer, reader))
}

fn checkpoint(conn: &rusqlite::Connection) -> Result<()> {
    let busy: i64 = conn.query_row("pragma wal_checkpoint(truncate)", [], |r| r.get(0))?;
    if busy != 0 {
        bail!("wal_checkpoint(truncate) busy={busy}");
    }
    Ok(())
}

fn migrate(conn: &rusqlite::Connection, schema: &[&str]) -> Result<()> {
    let ran: usize = conn.query_row("pragma user_version", [], |r| r.get::<_, i64>(0))? as usize;
    if schema.len() > ran {
        for stmt in &schema[ran..] {
            conn.execute_batch(stmt)?;
        }
        conn.execute_batch(&format!("pragma user_version = {}", schema.len()))?;
    }
    Ok(())
}

fn read_alarm_state(conn: &rusqlite::Connection) -> Result<(Option<i64>, Option<i64>, u64)> {
    conn.execute_batch(TIMERS_DDL)?;
    conn.execute_batch(ALARM_DDL)?;
    let first: Option<i64> = conn.query_row("select min(at) from database_timers", [], |r| r.get(0))?;
    let mut stmt = conn.prepare_cached("select armed, epoch from database_alarm where id = 0")?;
    let mut rows = stmt.query([])?;
    let (armed, epoch) = match rows.next()? {
        Some(r) => (r.get::<_, Option<i64>>(0)?, r.get::<_, i64>(1)? as u64),
        None => (None, 0),
    };
    Ok((first, armed, epoch))
}

fn write_alarm_state(conn: &rusqlite::Connection, armed: Option<i64>, epoch: u64) -> Result<()> {
    conn.execute_batch(ALARM_DDL)?;
    conn.execute(
        "insert into database_alarm (id, armed, epoch) values (0, ?1, ?2)
         on conflict (id) do update set armed = excluded.armed, epoch = excluded.epoch",
        rusqlite::params![armed, epoch as i64],
    )?;
    Ok(())
}

/// Reads SQLite's `-wal` file and returns `(size_in_pages, sorted_pages)` for the just-committed transaction,
/// or `None` if nothing changed (`Database.Log.changed/1`).
pub fn changed_pages(db_path: &Path) -> Result<Option<(u32, Vec<(u32, Vec<u8>)>)>> {
    let mut wal = db_path.as_os_str().to_owned();
    wal.push("-wal");
    let bytes = match fs::read(&wal) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if bytes.len() < 32 {
        return Ok(None);
    }
    let page_size = u32::from_be_bytes(bytes[8..12].try_into().unwrap()) as usize;
    if page_size == 0 {
        return Ok(None);
    }
    let salt = &bytes[16..24];
    let mut pages = BTreeMap::new();
    let mut size = 0u32;
    let mut at = 32usize;
    while at + 24 + page_size <= bytes.len() && &bytes[at + 8..at + 16] == salt {
        let number = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
        let ends = u32::from_be_bytes(bytes[at + 4..at + 8].try_into().unwrap());
        pages.insert(number, bytes[at + 24..at + 24 + page_size].to_vec());
        if ends > 0 {
            size = ends;
        }
        at += 24 + page_size;
    }
    if size == 0 {
        return Ok(None);
    }
    Ok(Some((size, pages.into_iter().collect())))
}

/// Applies a sequence of `LogEntry` page writes to `db_path` (`Database.Log.apply_entries/2`).
pub fn apply_entries(entries: &[LogEntry], db_path: &Path) -> Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(db_path)?;
    for entry in entries {
        let (Some(size), Some((_, first_page))) = (entry.size, entry.pages.first()) else {
            continue;
        };
        let page_size = first_page.len() as u64;
        for (page_num, data) in &entry.pages {
            let offset = (*page_num as u64 - 1) * page_size;
            file.seek(SeekFrom::Start(offset))?;
            file.write_all(data)?;
        }
        file.set_len(size as u64 * page_size)?;
    }
    Ok(())
}
