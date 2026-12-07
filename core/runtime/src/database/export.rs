//! Reading a database out of the bucket without holding its lease, and dumping it as SQL, to move it to another
//! SQLite (a Durable Object's). It reads as `DatabaseStorage::open` does (the newest snapshot, then every entry after
//! it) and changes nothing in the bucket.
//!
//! A table's rows are dumped, and hashed, as the text SQLite itself gives each value: `value_sql`. The target
//! runs the same `select` over what it loaded and hashes the same text, so a count and a hash tell the copy is the
//! database. SQLite's own text keeps 64-bit integers and blobs exact, which JSON would not.
use crate::database::bucket::{BucketStore, Codec};
use crate::database::format::{LogEntry, decode_snapshot, log_key, parse_numbered_key, snapshot_key};
use crate::database::storage::apply_entries;
use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::File;
use std::path::Path;

/// A statement the target's SQLite takes in one call: at most 100 KB, its limit.
const STATEMENT: usize = 60_000;
/// The rows of one message.
const MESSAGE: usize = 512_000;
/// The runtime's own alarm table: the alarm moves as the target's own, not as a table.
/// How many rows one hashed block of a table holds.
pub const BLOCK: u64 = 1024;
const ALARM: &str = "actor_alarm";

/// What reading a database found.
#[derive(Debug, Serialize)]
pub struct Read {
    /// The snapshot the file began as (0: none, the database began empty).
    pub snapshot: u64,
    /// The log's last entry: the file is the database as of it.
    pub number: u64,
    /// The entries applied after the snapshot.
    pub entries: u64,
}

/// A database that can't be read, and why: an encrypted one needs its keys, which this doesn't have.
#[derive(Debug)]
pub enum Unreadable {
    Encrypted,
    Missing(String),
}

impl std::fmt::Display for Unreadable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Encrypted => write!(f, "encrypted: its keys are the call's, not the bucket's"),
            Self::Missing(key) => write!(f, "{key} isn't in the bucket"),
        }
    }
}

impl std::error::Error for Unreadable {}

/// The keys of every database under `root` (`<root>/<owner>/<id>/own/<app>/`), as `prefix`es.
pub fn actors(bucket: &dyn BucketStore, root: &str) -> Result<Vec<String>> {
    let folders = |prefix: &str| -> Result<Vec<String>> {
        let mut out = Vec::new();
        let mut list = crate::database::bucket::List {
            prefix: prefix.to_string(),
            delimiter: Some("/".into()),
            ..Default::default()
        };
        loop {
            let page = bucket.page(&list)?;
            out.extend(page.prefixes);
            match page.cursor {
                Some(cursor) => list.cursor = Some(cursor),
                None => return Ok(out),
            }
        }
    };
    let mut found = Vec::new();
    let mut level = vec![root.to_string()];
    for _ in 0..3 {
        let mut next = Vec::new();
        for prefix in &level {
            for folder in folders(prefix)? {
                if folder.ends_with("/own/") {
                    found.extend(folders(&folder)?.into_iter().filter(|p| !p.ends_with("/own/")));
                } else {
                    next.push(folder);
                }
            }
        }
        level = next;
    }
    found.sort();
    Ok(found)
}

/// Writes the database at `prefix` (its `log/` and `snapshot/`) into `file`, as of the log's end when it read it.
pub fn read(bucket: &dyn BucketStore, prefix: &str, codec: &Codec, file: &Path) -> Result<Read> {
    let numbers = |kind: &str| -> Result<Vec<u64>> {
        Ok(bucket.list(&format!("{prefix}{kind}/"))?.iter().filter_map(|k| parse_numbered_key(k)).collect())
    };
    let (snapshots, logs) = (numbers("snapshot")?, numbers("log")?);
    let number = logs.iter().chain(&snapshots).copied().max().unwrap_or(0);
    // The newest snapshot that's there (the older one is kept for one removed or not yet complete).
    let mut tried = snapshots.clone();
    tried.sort_unstable_by(|a, b| b.cmp(a));
    let mut began = None;
    for n in tried.iter().copied().chain([0]) {
        if n == 0 {
            File::create(file)?;
            began = Some(0);
            break;
        }
        let key = snapshot_key(prefix, n);
        if let Some((sealed, _)) = bucket.read(&key)? {
            let blob = open(codec, &key, &sealed)?;
            decode_snapshot(blob.as_slice(), File::create(file)?).with_context(|| format!("decompress {key}"))?;
            began = Some(n);
            break;
        }
    }
    let snapshot = began.context("no snapshot")?;
    let mut entries = Vec::new();
    for n in snapshot + 1..=number {
        let key = log_key(prefix, n);
        let (sealed, _) = bucket.read(&key)?.ok_or(Unreadable::Missing(key.clone()))?;
        entries.push(LogEntry::decode(&open(codec, &key, &sealed)?).with_context(|| format!("decode {key}"))?);
    }
    apply_entries(&entries, file)?;
    Ok(Read { snapshot, number, entries: entries.len() as u64 })
}

fn open(codec: &Codec, key: &str, sealed: &[u8]) -> Result<Vec<u8>> {
    // Both a snapshot and an entry are zstd frames when plain; what isn't was sealed under keys.
    if matches!(codec, Codec::Plain) && !sealed.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        return Err(Unreadable::Encrypted.into());
    }
    codec.open(key, sealed).with_context(|| format!("open {key}"))
}

/// A table as it's copied.
#[derive(Debug, Serialize)]
pub struct Table {
    pub name: String,
    /// `create table …`, as the database keeps it.
    pub create: String,
    /// The `select` of one text per row, `(value, …)`, in the order they're copied and hashed.
    pub select: String,
    /// `insert into "name"("column", …) values `.
    pub insert: String,
    pub rows: u64,
    pub sha256: String,
}

/// What a database is, to the byte of every value: its tables, with rows and hashes, the statements that follow the
/// data (indexes, triggers, views), `user_version` and the alarm.
#[derive(Debug, Serialize)]
pub struct Manifest {
    pub user_version: i64,
    pub tables: Vec<Table>,
    pub after: Vec<String>,
    pub alarm: Option<i64>,
    /// Over every statement of the schema, sorted.
    pub schema_sha256: String,
}

fn quote_name(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// The SQL text of a value, exact: integers and blobs by `quote`, reals to 17 digits.
fn value_sql(column: &str) -> String {
    let c = quote_name(column);
    format!("case typeof({c}) when 'integer' then cast({c} as text) when 'real' then printf('%!.17g', {c}) else quote({c}) end")
}

pub fn manifest(db: &rusqlite::Connection) -> Result<Manifest> {
    let user_version: i64 = db.query_row("pragma user_version", [], |r| r.get(0))?;
    let mut schema = db.prepare("select type, name, tbl_name, sql from sqlite_schema where sql is not null order by rowid")?;
    let objects: Vec<(String, String, String, String)> =
        schema.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?.collect::<Result<_, _>>()?;
    let mut statements: Vec<String> = Vec::new();
    let (mut tables, mut after) = (Vec::new(), Vec::new());
    for (kind, name, owner, sql) in &objects {
        // The alarm table, its indexes, and SQLite's own tables aren't copied.
        if name.starts_with("sqlite_") || owner == ALARM {
            continue;
        }
        statements.push(sql.clone());
        if kind == "table" {
            tables.push((name.clone(), sql.clone()));
        } else {
            after.push(sql.clone());
        }
    }
    let mut out = Vec::new();
    for (name, create) in tables {
        let columns: Vec<String> = db
            .prepare(&format!("select name from pragma_table_xinfo({}) where hidden = 0", quote_literal(&name)))?
            .query_map([], |r| r.get(0))?
            .collect::<Result<_, _>>()?;
        let order = if db.prepare(&format!("select rowid from {} limit 0", quote_name(&name))).is_ok() {
            "rowid".to_string()
        } else {
            let keys: Vec<String> = db
                .prepare(&format!("select name from pragma_table_info({}) where pk > 0 order by pk", quote_literal(&name)))?
                .query_map([], |r| Ok(quote_name(&r.get::<_, String>(0)?)))?
                .collect::<Result<_, _>>()?;
            keys.join(", ")
        };
        let values: Vec<String> = columns.iter().map(|c| value_sql(c)).collect();
        let select = format!("select '(' || {} || ')' from {} order by {order}", values.join(" || ',' || "), quote_name(&name));
        let insert = format!(
            "insert into {}({}) values ",
            quote_name(&name),
            columns.iter().map(|c| quote_name(c)).collect::<Vec<_>>().join(", ")
        );
        // A table's hash is the hash of its blocks' hashes, a block 1024 rows: the target, with only WebCrypto's
        // whole-input digest, never holds more than a block.
        let (mut rows, mut block, mut blocks) = (0u64, Sha256::new(), Sha256::new());
        let mut stmt = db.prepare(&select)?;
        let mut cursor = stmt.query([])?;
        while let Some(row) = cursor.next()? {
            block.update(row.get::<_, String>(0)?.as_bytes());
            block.update(b"\n");
            rows += 1;
            if rows % BLOCK == 0 {
                blocks.update(std::mem::take(&mut block).finalize());
            }
        }
        if rows % BLOCK != 0 {
            blocks.update(block.finalize());
        }
        let hash = blocks;
        out.push(Table { name, create, select, insert, rows, sha256: hex::encode(hash.finalize()) });
    }
    let alarm = db
        .query_row(&format!("select at from {ALARM} where id = 0"), [], |r| r.get::<_, Option<i64>>(0))
        .unwrap_or(None);
    Ok(Manifest { user_version, tables: out, after, alarm, schema_sha256: schema_sha256(statements) })
}

/// Over the schema's statements in order of their text, as the target creates them in its own order.
pub fn schema_sha256(mut statements: Vec<String>) -> String {
    statements.sort();
    let mut hasher = Sha256::new();
    for statement in statements {
        hasher.update(statement.as_bytes());
        hasher.update([0]);
    }
    hex::encode(hasher.finalize())
}

fn quote_literal(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// A table's rows as messages of statements, each `{ table, first, count, statements: [{ sql, params? }] }`, `first`
/// the index of its first row, which is what lets the target take a message twice or tell it missed one.
pub fn rows(db: &rusqlite::Connection, table: &Table, from: u64, mut send: impl FnMut(Value) -> Result<()>) -> Result<()> {
    let mut stmt = db.prepare(&table.select)?;
    let mut cursor = stmt.query([])?;
    let (mut index, mut first, mut count, mut size) = (0u64, from, 0u64, 0usize);
    let (mut statements, mut tuples, mut tuple_size): (Vec<Value>, Vec<String>, usize) = (Vec::new(), Vec::new(), 0);
    let flush = |statements: &mut Vec<Value>, tuples: &mut Vec<String>, tuple_size: &mut usize| {
        if !tuples.is_empty() {
            statements.push(json!({ "sql": format!("{}{}", table.insert, tuples.join(",")) }));
            tuples.clear();
            *tuple_size = 0;
        }
    };
    while let Some(row) = cursor.next()? {
        let tuple: String = row.get(0)?;
        index += 1;
        if index <= from {
            continue;
        }
        if tuple.len() > STATEMENT {
            flush(&mut statements, &mut tuples, &mut tuple_size);
            statements.push(big_row(db, table, index - 1)?);
        } else {
            if tuple_size + tuple.len() > STATEMENT {
                flush(&mut statements, &mut tuples, &mut tuple_size);
            }
            tuple_size += tuple.len() + 1;
            tuples.push(tuple.clone());
        }
        size += tuple.len();
        count += 1;
        if size > MESSAGE {
            flush(&mut statements, &mut tuples, &mut tuple_size);
            send(json!({ "table": table.name, "first": first, "count": count, "statements": statements }))?;
            (first, count, size, statements) = (first + count, 0, 0, Vec::new());
        }
    }
    flush(&mut statements, &mut tuples, &mut tuple_size);
    if count > 0 {
        send(json!({ "table": table.name, "first": first, "count": count, "statements": statements }))?;
    }
    Ok(())
}

/// A row too long for a statement: its values as parameters, blobs in base64. An integer beyond 2^53 can't be one.
fn big_row(db: &rusqlite::Connection, table: &Table, at: u64) -> Result<Value> {
    let columns: Vec<&str> = table.insert[table.insert.find('(').unwrap() + 1..table.insert.rfind(')').unwrap()]
        .split(", ")
        .collect();
    let order = table.select.rsplit(" order by ").next().unwrap();
    let from = table.select.split(" from ").last().unwrap().split(" order by ").next().unwrap();
    let mut stmt = db.prepare(&format!("select {} from {from} order by {order} limit 1 offset {at}", columns.join(", ")))?;
    let params = stmt.query_row([], |r| {
        (0..columns.len())
            .map(|i| {
                Ok(match r.get_ref(i)? {
                    rusqlite::types::ValueRef::Null => Value::Null,
                    rusqlite::types::ValueRef::Integer(n) if n.unsigned_abs() < 1 << 53 => json!(n),
                    rusqlite::types::ValueRef::Integer(_) => return Err(rusqlite::Error::InvalidQuery),
                    rusqlite::types::ValueRef::Real(f) => json!(f),
                    rusqlite::types::ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                    rusqlite::types::ValueRef::Blob(b) => json!({ "blob": STANDARD.encode(b) }),
                })
            })
            .collect::<rusqlite::Result<Vec<Value>>>()
    })
    .context("a long row holds an integer beyond 2^53")?;
    let marks = vec!["?"; columns.len()].join(",");
    Ok(json!({ "sql": format!("{}({marks})", table.insert), "params": params }))
}

/// Per table: its rows and hash, to put beside the target's.
pub fn summary(manifest: &Manifest) -> BTreeMap<&str, (u64, &str)> {
    manifest.tables.iter().map(|t| (t.name.as_str(), (t.rows, t.sha256.as_str()))).collect()
}

/// A database too different from what the target can hold, found before any is sent.
pub fn check(manifest: &Manifest) -> Result<()> {
    for t in &manifest.tables {
        if t.create.to_lowercase().contains("virtual table") {
            bail!("{} is a virtual table", t.name);
        }
    }
    Ok(())
}

/// Loads a database's dump into an empty SQLite as a target does, and gives that copy's manifest: what a dry run
/// checks the dump by.
pub fn copy(db: &rusqlite::Connection, manifest: &Manifest) -> Result<Manifest> {
    let target = rusqlite::Connection::open_in_memory()?;
    for table in &manifest.tables {
        target.execute_batch(&table.create)?;
    }
    for table in &manifest.tables {
        rows(db, table, 0, |message| {
            for statement in message["statements"].as_array().into_iter().flatten() {
                let params = statement["params"].as_array().into_iter().flatten().map(|p| match p {
                    Value::Null => rusqlite::types::Value::Null,
                    Value::String(s) => rusqlite::types::Value::Text(s.clone()),
                    Value::Number(n) => n.as_i64().map_or_else(
                        || rusqlite::types::Value::Real(n.as_f64().unwrap_or_default()),
                        rusqlite::types::Value::Integer,
                    ),
                    blob => rusqlite::types::Value::Blob(STANDARD.decode(blob["blob"].as_str().unwrap_or_default()).unwrap_or_default()),
                });
                target.execute(statement["sql"].as_str().unwrap_or_default(), rusqlite::params_from_iter(params))?;
            }
            Ok(())
        })?;
    }
    for statement in &manifest.after {
        target.execute_batch(statement)?;
    }
    target.execute_batch(&format!("pragma user_version = {}", manifest.user_version))?;
    self::manifest(&target)
}
