//! An Actor's SQLite storage: a copy on this server's disk of the database its log in the bucket is
//! (`Database.Lease`, `Database.Log`). It makes the calls of `lease.rs`'s machines against the bucket and the copy.
//!
//! A transaction commits to the copy, and its changed pages (SQLite's write-ahead log, which holds that one
//! transaction) are written as the log's next entry; only once that's logged is it answered, so nothing answered is
//! lost with this server. Where another server wrote that entry first, this one lost the lease and throws the copy
//! away. Stopping, it keeps the copy named by the entry it's at, and opening again it reads only the log after it.
use crate::database::bucket::{BucketStore, Codec, WriteStatus};
use crate::database::format::{
    LogEntry, Pages, decode_snapshot, encode_snapshot, log_key, parse_numbered_key, snapshot_key,
};
use crate::database::lease::{
    self, Answer, Check, Checked, Compact, Entry, Look, Looked, Machine, Next, Op, Seen, Write, Wrote,
};
use crate::database::timers::{self, ArmedDecision};
use anyhow::{Context, Result, anyhow};
use rusqlite::types::{Value as SqlVal, ValueRef};
use serde_json::{Map, Value, json};
use std::fs::{self, File, OpenOptions};
use std::io::{Seek, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const ALARM_DDL: &str = "create table if not exists actor_alarm (id integer primary key check (id = 0), at integer, armed integer, epoch integer not null default 0)";

/// Why a call wasn't run, or wasn't answered as done.
#[derive(Debug)]
pub enum StorageError {
    /// Another server holds the lease (`None`: nobody, and this server doesn't take it): pass the call on.
    HeldBy(Option<String>),
    /// The call brought a codec the open database can't run under: open it again under the call's.
    CodecChanged,
    /// The bucket didn't answer a write: whether it's logged, only the log says.
    Ambiguous,
    /// The bucket didn't answer before anything changed.
    Unreached,
    /// The call itself, or this server's copy, failed.
    Other(anyhow::Error),
}

impl std::fmt::Display for StorageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HeldBy(Some(s)) => write!(f, "the database's lease is held by {s}"),
            Self::HeldBy(None) => write!(f, "nobody holds the database's lease"),
            Self::CodecChanged => write!(f, "the call's keys aren't the open database's"),
            Self::Ambiguous => write!(f, "the bucket didn't answer the write, so it may or may not be logged"),
            Self::Unreached => write!(f, "the bucket didn't answer"),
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

impl From<std::io::Error> for StorageError {
    fn from(e: std::io::Error) -> Self {
        Self::Other(e.into())
    }
}

impl From<rusqlite::Error> for StorageError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Other(e.into())
    }
}

/// `ctx.storage` inside a transaction.
pub struct SqlTx<'a> {
    conn: &'a rusqlite::Connection,
    /// Whether it set the alarm, which `commit` writes a marker for.
    pub alarm_set: bool,
}

impl SqlTx<'_> {
    /// How many rows the last statement wrote.
    pub fn written(&self) -> u64 {
        self.conn.changes()
    }

    /// `ctx.storage.sql.exec(sql, ...params)`: the rows, each as an object by column name.
    /// Runs `sql` with `params`: its rows. With `reading`, as a query's, a statement that would write is refused.
    pub fn exec(&mut self, sql: &str, params: &[Value], reading: bool) -> Result<Vec<Map<String, Value>>> {
        let params = params.iter().map(|v| match v {
            Value::Null => SqlVal::Null,
            Value::Bool(b) => SqlVal::Integer(*b as i64),
            Value::Number(n) => {
                n.as_i64().map_or_else(|| SqlVal::Real(n.as_f64().unwrap_or_default()), SqlVal::Integer)
            }
            Value::String(s) => SqlVal::Text(s.clone()),
            other => SqlVal::Text(other.to_string()),
        });
        let mut stmt = self.conn.prepare_cached(sql).with_context(|| format!("prepare SQL: {sql}"))?;
        anyhow::ensure!(
            !reading || stmt.readonly(),
            "A query only reads, so its answers can be kept and asked again: write in a mutation. ({sql})"
        );
        let names: Vec<String> = stmt.column_names().map(String::from).collect();
        let mut rows = stmt.query(rusqlite::params_from_iter(params))?;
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

    /// Copies every row of every table of the SQLite file at `from`, whose schema is this database's, into it: how
    /// many. A network's data comes in this way as it moves to the runtime (`src/bin/convert.rs`).
    pub fn copy_from(&mut self, from: &Path) -> Result<u64> {
        let source = rusqlite::Connection::open_with_flags(from, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tables: Vec<String> = source
            .prepare("select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' order by name")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut copied = 0;
        for table in tables {
            let mut read = source.prepare(&format!("select * from \"{table}\""))?;
            let width = read.column_count();
            let marks = vec!["?"; width].join(", ");
            // In place of a row a migration put there.
            let mut write = self.conn.prepare(&format!("insert or replace into \"{table}\" values ({marks})"))?;
            let mut rows = read.query([])?;
            while let Some(row) = rows.next()? {
                let values: Vec<SqlVal> = (0..width).map(|i| row.get(i)).collect::<rusqlite::Result<_>>()?;
                write.execute(rusqlite::params_from_iter(values))?;
                copied += 1;
            }
        }
        Ok(copied)
    }

    /// `ctx.storage.setAlarm(scheduledTime)`, or `deleteAlarm()` with `None`.
    pub fn set_alarm(&mut self, at: Option<i64>) -> Result<()> {
        self.conn.execute_batch(ALARM_DDL)?;
        self.conn.execute(
            "insert into actor_alarm (id, at) values (0, ?1) on conflict (id) do update set at = excluded.at",
            [at],
        )?;
        self.alarm_set = true;
        Ok(())
    }

    /// `ctx.storage.getAlarm()`.
    pub fn get_alarm(&mut self) -> Result<Option<i64>> {
        Ok(alarm(self.conn)?.0)
    }
}

/// Where a database is: this server, its keys in the bucket, and the folder its copy is kept in.
#[derive(Clone)]
pub struct Place {
    pub server: String,
    /// `<...>/own/<app>/`: its `log/` and `snapshot/` are under it.
    pub prefix: String,
    /// Its alarm markers, `<alarm_prefix><due>-<id>`.
    pub alarm_prefix: String,
    pub folder: PathBuf,
    pub bucket: Arc<dyn BucketStore>,
}

/// Who holds a database's lease, as this server last read its log.
pub enum Held {
    Here(Box<DatabaseStorage>),
    /// Another server (`None`: nobody, and this server didn't take it), as of the log's entry `number`.
    By {
        holder: Option<String>,
        number: u64,
    },
}

/// A database this server holds the lease of.
pub struct DatabaseStorage {
    place: Place,
    codec: Codec,
    db: Option<rusqlite::Connection>,
    /// The log's entry the copy is the database as of.
    pub number: u64,
    /// Pages logged since the last snapshot, and the database's size in pages.
    logged: u64,
    pages: u64,
}

impl DatabaseStorage {
    /// Reads the log and holds the lease where it names this server, or is free and this server `takes`.
    pub fn open(place: Place, codec: Codec, takes: bool) -> std::result::Result<Held, StorageError> {
        let mut s = Self { place, codec, db: None, number: 0, logged: 0, pages: 0 };
        let kept = s.kept();
        match s.run(Look::new(s.place.server.clone(), takes, kept.map(|k| k.0)))? {
            Looked::Hold { kept: used, entries, number } => {
                let copy = s.copy();
                s.logged = match kept.filter(|_| used) {
                    Some((at, logged)) => {
                        // Only the kept copy stays: a copy left by a server that stopped partway, and its
                        // write-ahead log, are what the log may not have.
                        let kept = s.kept_path(at, logged);
                        for file in fs::read_dir(&s.place.folder).context("read the database's folder")?.flatten() {
                            if file.path() != kept {
                                fs::remove_file(file.path()).context("clear the database's folder")?;
                            }
                        }
                        fs::rename(kept, &copy).context("open the kept copy")?;
                        logged
                    }
                    None => 0,
                };
                let entries: Vec<LogEntry> = entries.into_iter().map(LogEntry::from).collect();
                apply_entries(&entries, &copy)?;
                s.logged += entries.iter().map(|e| e.pages.len() as u64).sum::<u64>();
                s.number = number;
                let db = rusqlite::Connection::open(&copy)?;
                db.execute_batch(
                    "pragma journal_mode = wal; pragma synchronous = off; pragma wal_autocheckpoint = 0;",
                )?;
                s.pages = db.query_row("pragma page_count", [], |r| r.get::<_, i64>(0))? as u64;
                s.db = Some(db);
                Ok(Held::Here(Box::new(s)))
            }
            Looked::Follow { holder, number } => Ok(Held::By { holder, number }),
            Looked::Unreached => Err(StorageError::Unreached),
        }
    }

    /// Takes the lease from `holder`, which didn't run a call, by writing the entry after `number`, the last this
    /// server read, unless `holder` is still `connected` to others (so it's this one that's cut off); then reads the
    /// log, which says who holds it now.
    pub fn take_over(
        place: Place,
        codec: Codec,
        holder: Option<String>,
        number: u64,
        connected: bool,
    ) -> std::result::Result<Held, StorageError> {
        if connected {
            return Ok(Held::By { holder, number });
        }
        let s = Self { place, codec, db: None, number, logged: 0, pages: 0 };
        s.run(Write::new(number + 1, Entry::lease(Some(s.place.server.clone()))))?;
        Self::open(s.place, s.codec, true)
    }

    /// Runs `fun` as one transaction under the call's `codec` (`begin`, then `commit`).
    pub fn transaction<T>(
        &mut self,
        codec: &Codec,
        schema: &[&str],
        seen: Seen,
        fun: impl FnOnce(&mut SqlTx<'_>) -> Result<T>,
    ) -> std::result::Result<(T, u64), StorageError> {
        self.begin(codec, schema, seen)?;
        let db = self.db.as_ref().ok_or_else(|| anyhow!("the database is closed"))?;
        let mut tx = SqlTx { conn: db, alarm_set: false };
        match fun(&mut tx) {
            Ok(value) => {
                let alarm_set = tx.alarm_set;
                Ok((value, self.commit(alarm_set)?))
            }
            Err(e) => {
                self.rollback();
                Err(StorageError::Other(e))
            }
        }
    }

    /// Opens a transaction under the call's `codec`, after a look at the log where the caller has `seen` newer than
    /// the copy. `schema` is the database's migrations, run in order where `pragma user_version` says they haven't
    /// been. What runs in it is `tx`'s, and it ends with `commit` or `rollback`.
    pub fn begin(&mut self, codec: &Codec, schema: &[&str], seen: Seen) -> std::result::Result<(), StorageError> {
        if !self.codec.runs(codec) {
            self.close(true);
            return Err(StorageError::CodecChanged);
        }
        self.codec = codec.clone();
        if !lease::answers(self.number, seen) {
            self.renew()?;
        }
        let db = self.db.as_ref().ok_or_else(|| anyhow!("the database is closed"))?;
        db.execute_batch("begin immediate")?;
        if let Err(e) = migrate(db, schema) {
            db.execute_batch("rollback")?;
            return Err(StorageError::Other(e));
        }
        Ok(())
    }

    /// `ctx.storage` in the open transaction.
    pub fn tx(&self) -> Result<SqlTx<'_>> {
        Ok(SqlTx { conn: self.db.as_ref().ok_or_else(|| anyhow!("the database is closed"))?, alarm_set: false })
    }

    /// Commits the open transaction and answers once what it changed is logged: the log's entry it's as of. Where
    /// it set the alarm (`alarm_set`), a marker in the bucket is written for it first, so the alarm fires after a
    /// crash too.
    pub fn commit(&mut self, alarm_set: bool) -> std::result::Result<u64, StorageError> {
        let db = self.db.as_ref().ok_or_else(|| anyhow!("the database is closed"))?;
        let mut written = None;
        let armed = (|| -> std::result::Result<(), StorageError> {
            while alarm_set {
                let (at, armed, epoch) = alarm(db)?;
                match timers::check_armed(at, armed, epoch, written) {
                    ArmedDecision::Ok => break,
                    ArmedDecision::UpdateArmed { armed, epoch } => {
                        db.execute(
                            "update actor_alarm set armed = ?1, epoch = ?2",
                            rusqlite::params![armed, epoch as i64],
                        )?;
                        break;
                    }
                    ArmedDecision::NeedAlarm { at, epoch } => {
                        self.write_alarm_marker(at)?;
                        written = Some((at, epoch));
                    }
                }
            }
            Ok(())
        })();
        if let Err(e) = armed {
            db.execute_batch("rollback")?;
            return Err(e);
        }
        db.execute_batch("commit")?;
        self.log()?;
        Ok(self.number)
    }

    /// Throws away what the open transaction did.
    pub fn rollback(&mut self) {
        if let Some(db) = &self.db {
            let _ = db.execute_batch("rollback");
        }
    }

    /// Logs what the transaction just committed changed, then keeps a snapshot where one is due. Where that fails,
    /// the copy holds what the log may not, and is thrown away.
    fn log(&mut self) -> std::result::Result<(), StorageError> {
        let logged = self.log_write().and_then(|()| {
            if !lease::snapshot_due(self.logged, self.pages) {
                return Ok(());
            }
            self.logged = 0;
            // A database mostly of free pages is vacuumed first: that's a write of its own, logged as any other.
            let db = self.db.as_ref().expect("open while logging");
            let (free, all): (i64, i64) = db.query_row(
                "select freelist_count, page_count from pragma_freelist_count(), pragma_page_count()",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let (free, all) = (free as u64, all as u64);
            if free >= lease::SNAPSHOT_LEAST_PAGES && free * 2 >= all {
                db.execute_batch("vacuum")?;
                self.log_write()?;
            }
            self.run(Compact::new(self.number))?;
            Ok(())
        });
        if logged.is_err() {
            self.close(false);
        }
        logged
    }

    fn log_write(&mut self) -> std::result::Result<(), StorageError> {
        let Some((size, pages)) = changed_pages(&self.copy())? else { return Ok(()) };
        let count = pages.len() as u64;
        let entry = Entry { server: Some(self.place.server.clone()), write: Some((size, pages)) };
        match self.run(Write::new(self.number + 1, entry))? {
            Wrote::Logged => {}
            Wrote::Lost => return Err(StorageError::HeldBy(None)),
            Wrote::Unreached => return Err(StorageError::Ambiguous),
        }
        self.number += 1;
        self.logged += count;
        self.pages = size.into();
        checkpoint(self.db.as_ref().expect("open while logging"))?;
        Ok(())
    }

    /// Looks at the log's next entry, as a holder does now and then and before a read that must be current: where
    /// another server wrote it, this one lost the lease and closes.
    pub fn renew(&mut self) -> std::result::Result<(), StorageError> {
        match self.run(Check::new(self.number))? {
            Checked::Current => Ok(()),
            Checked::Lost => {
                self.close(false);
                Err(StorageError::HeldBy(None))
            }
            Checked::Unreached => Err(StorageError::Unreached),
        }
    }

    /// When its alarm is set for, as its copy here says.
    pub fn alarm_at(&self) -> Option<i64> {
        self.db.as_ref().and_then(|db| alarm(db).ok()).and_then(|(at, _, _)| at)
    }

    /// Finds the alarm due by `now` and clears it in a logged transaction, before `alarm()` runs, so it runs once.
    pub fn take_due_alarm(&mut self, now: i64) -> std::result::Result<Option<i64>, StorageError> {
        let codec = self.codec.clone();
        let (due, _) = self.transaction(&codec, &[], Seen::Any, |tx| {
            let at = tx.get_alarm()?.filter(|at| *at <= now);
            if at.is_some() {
                tx.set_alarm(None)?;
            }
            Ok(at)
        })?;
        Ok(due)
    }

    /// Writes an alarm marker where the alarm has none, and removes the markers before it (`Database.Timers.reconcile`).
    pub fn reconcile_alarms(&mut self) -> std::result::Result<(), StorageError> {
        let prefix = self.place.alarm_prefix.clone();
        let markers: Vec<(String, i64)> = (self.place.bucket.list(&prefix).map_err(|_| StorageError::Unreached)?)
            .into_iter()
            .filter_map(|k| timers::parse_alarm_due(&prefix, &k).map(|due| (k, due)))
            .collect();
        let codec = self.codec.clone();
        let (plan, _) = self.transaction(&codec, &[], Seen::Any, |tx| {
            let (at, _, epoch) = alarm(tx.conn)?;
            let plan = timers::reconcile_plan(at, &markers, epoch);
            if let Some((armed, epoch)) = plan.update_armed {
                tx.conn
                    .execute("update actor_alarm set armed = ?1, epoch = ?2", rusqlite::params![armed, epoch as i64])?;
            }
            Ok(plan)
        })?;
        if let Some(at) = plan.write_alarm {
            self.write_alarm_marker(at)?;
        }
        for key in plan.remove_keys {
            self.place.bucket.remove(&key)?;
        }
        Ok(())
    }

    fn write_alarm_marker(&self, at: i64) -> Result<()> {
        let mut id = [0u8; 4];
        getrandom::fill(&mut id).map_err(|e| anyhow!("an alarm's id: {e}"))?;
        self.place.bucket.write(&timers::format_alarm_key(&self.place.alarm_prefix, at, &hex::encode(id)), &[])
    }

    /// Stops holding the database, keeping its copy: hands the lease on, unless this server's next build takes over
    /// by the same key (`returning`), which then holds it at once from the copy, with nothing written.
    pub fn stop(mut self, returning: bool) {
        let number = self.number;
        self.close(true);
        if !returning {
            let _ = self.run(Write::new(number + 1, Entry::lease(None)));
        }
    }

    /// Closes the copy: kept as `kept-<number>-<logged>.sqlite` where it's the log's, else thrown away.
    fn close(&mut self, keep: bool) {
        if self.db.take().is_none() {
            return;
        }
        if !(keep && fs::rename(self.copy(), self.kept_path(self.number, self.logged)).is_ok()) {
            let _ = fs::remove_dir_all(&self.place.folder);
        }
    }

    fn copy(&self) -> PathBuf {
        self.place.folder.join("copy.sqlite")
    }

    fn kept_path(&self, number: u64, logged: u64) -> PathBuf {
        self.place.folder.join(format!("kept-{number}-{logged}.sqlite"))
    }

    /// The kept copy's entry number and pages logged since its snapshot.
    fn kept(&self) -> Option<(u64, u64)> {
        fs::read_dir(&self.place.folder)
            .ok()?
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let (n, l) = name.strip_prefix("kept-")?.strip_suffix(".sqlite")?.split_once('-')?;
                Some((n.parse().ok()?, l.parse().ok()?))
            })
            .max()
    }

    /// Runs a machine to its end. The bucket not answering is an answer it's handed; the copy or the call's keys
    /// failing ends it.
    fn run<M: Machine<Pages>>(
        &self,
        (mut machine, mut op): (M, Op<Pages>),
    ) -> std::result::Result<M::Out, StorageError> {
        loop {
            let answer = match self.perform(op) {
                Err(StorageError::Unreached) => Answer::Unreached,
                answer => answer?,
            };
            match machine.step(answer) {
                Next::Call(next) => op = next,
                Next::Done(out) => return Ok(out),
            }
        }
    }

    /// Makes one of a machine's calls.
    fn perform(&self, op: Op<Pages>) -> std::result::Result<Answer<Pages>, StorageError> {
        let (bucket, prefix) = (&self.place.bucket, &self.place.prefix);
        let numbers = |kind: &str| -> std::result::Result<Answer<Pages>, StorageError> {
            let keys = reached(bucket.list(&format!("{prefix}{kind}/")))?;
            Ok(Answer::Numbers(keys.iter().filter_map(|k| parse_numbered_key(k)).collect()))
        };
        Ok(match op {
            Op::Snapshots => numbers("snapshot")?,
            Op::Logs => numbers("log")?,
            Op::Read(n) => Answer::Entry(match reached(bucket.read(&log_key(prefix, n)))? {
                Some((raw, _)) => Some(LogEntry::decode(&self.codec.open(&log_key(prefix, n), &raw)?)?.into()),
                None => None,
            }),
            Op::Floor => Answer::Number(match reached(bucket.read(&format!("{prefix}log/floor")))? {
                Some((raw, _)) => number(&raw)?,
                None => 0,
            }),
            Op::Write(n, entry) => {
                let sealed = self.codec.seal(&log_key(prefix, n), &LogEntry::from(entry).encode()?)?;
                match reached(bucket.write_if_absent(&log_key(prefix, n), &sealed))? {
                    WriteStatus::Ok => Answer::Wrote,
                    WriteStatus::Exists => Answer::Exists,
                }
            }
            Op::Restore(n) => {
                let snapshot = if n == 0 {
                    Some(Vec::new())
                } else {
                    reached(bucket.read(&snapshot_key(prefix, n)))?.map(|s| s.0)
                };
                let Some(sealed) = snapshot else { return Ok(Answer::Absent) };
                let _ = fs::remove_dir_all(&self.place.folder);
                fs::create_dir_all(&self.place.folder)?;
                let file = File::create(self.copy())?;
                if n > 0 {
                    decode_snapshot(self.codec.open(&snapshot_key(prefix, n), &sealed)?.as_slice(), file)?;
                }
                Answer::Done
            }
            Op::Keep(n) => {
                let mut zstd = Vec::new();
                encode_snapshot(File::open(self.copy())?, &mut zstd)?;
                reached(bucket.write(&snapshot_key(prefix, n), &self.codec.seal(&snapshot_key(prefix, n), &zstd)?))?;
                Answer::Done
            }
            Op::RemoveSnapshot(n) => {
                reached(bucket.remove(&snapshot_key(prefix, n)))?;
                Answer::Done
            }
            Op::RemoveLog(n) => {
                reached(bucket.remove(&log_key(prefix, n)))?;
                Answer::Done
            }
            Op::RaiseFloor(n) => {
                let raised = reached(bucket.update(&format!("{prefix}log/floor"), &|was| {
                    let was: u64 = was.and_then(|b| std::str::from_utf8(b).ok()?.trim().parse().ok()).unwrap_or(0);
                    was.max(n).to_string().into_bytes()
                }))?;
                Answer::Number(number(&raised)?)
            }
        })
    }
}

/// The bucket's answer, or `Unreached` where it gave none (`BucketStore` errs only for that).
fn reached<T>(answer: Result<T>) -> std::result::Result<T, StorageError> {
    answer.map_err(|_| StorageError::Unreached)
}

fn number(raw: &[u8]) -> Result<u64> {
    Ok(std::str::from_utf8(raw)?.trim().parse()?)
}

fn checkpoint(db: &rusqlite::Connection) -> Result<()> {
    let busy: i64 = db.query_row("pragma wal_checkpoint(truncate)", [], |r| r.get(0))?;
    anyhow::ensure!(busy == 0, "SQLite couldn't checkpoint its write-ahead log");
    Ok(())
}

/// Runs the migrations of `schema` that `pragma user_version` says `db` hasn't run yet.
pub fn migrate(db: &rusqlite::Connection, schema: &[&str]) -> Result<()> {
    let ran = db.query_row("pragma user_version", [], |r| r.get::<_, i64>(0))? as usize;
    for stmt in schema.iter().skip(ran) {
        db.execute_batch(stmt)?;
    }
    if schema.len() > ran {
        db.execute_batch(&format!("pragma user_version = {}", schema.len()))?;
    }
    Ok(())
}

/// The alarm, how early a marker is sure to be there (`armed`), and how many times markers were removed (`epoch`).
fn alarm(db: &rusqlite::Connection) -> Result<(Option<i64>, Option<i64>, u64)> {
    db.execute_batch(ALARM_DDL)?;
    let row = db.query_row("select at, armed, epoch from actor_alarm where id = 0", [], |r| {
        Ok((r.get(0)?, r.get(1)?, r.get::<_, i64>(2)? as u64))
    });
    match row {
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok((None, None, 0)),
        row => Ok(row?),
    }
}

/// What the transaction just committed to the copy at `db` changed: the file's size in pages and the pages it
/// wrote, from SQLite's write-ahead log, which holds only that transaction
/// (https://www.sqlite.org/fileformat2.html#the_write_ahead_log). `None` where it changed nothing.
pub fn changed_pages(db: &Path) -> Result<Option<Pages>> {
    let mut wal = db.as_os_str().to_owned();
    wal.push("-wal");
    let bytes = match fs::read(&wal) {
        Ok(b) if b.len() >= 32 => b,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let word = |at: usize| u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
    let page = word(8) as usize;
    let salt = &bytes[16..24];
    let (mut pages, mut size, mut at) = (std::collections::BTreeMap::new(), 0, 32);
    while at + 24 + page <= bytes.len() && &bytes[at + 8..at + 16] == salt {
        pages.insert(word(at), bytes[at + 24..at + 24 + page].to_vec());
        // The frame that ends a transaction says the file's size in pages; the others say 0.
        size = word(at + 4);
        at += 24 + page;
    }
    Ok((size > 0).then(|| (size, pages.into_iter().collect())))
}

/// Writes the pages of `entries` into the database file at `db`, which is the database as it was before them.
pub fn apply_entries(entries: &[LogEntry], db: &Path) -> Result<()> {
    let mut file = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(db)?;
    for entry in entries {
        let (Some(size), Some((_, first))) = (entry.size, entry.pages.first()) else { continue };
        let page = first.len() as u64;
        for (number, data) in &entry.pages {
            file.seek(SeekFrom::Start((*number as u64 - 1) * page))?;
            file.write_all(data)?;
        }
        file.set_len(size as u64 * page)?;
    }
    Ok(())
}
