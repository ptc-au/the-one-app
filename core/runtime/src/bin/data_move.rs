//! Moves Actors' databases from the bucket (log and snapshots, `core/runtime/src/database`) into Durable Objects'
//! SQLite (`core/edge/data-move.ts` takes them in). It reads as a server opens a database and changes nothing in the
//! bucket.
//!
//!     data-move list    --bucket <url> --keys <file> [--root <prefix>]
//!     data-move dry-run --bucket <url> --keys <file> [--root <prefix>] [--only <app>]
//!     data-move move    --bucket <url> --keys <file> --prefix <actor's prefix> --to <url> --token <file>
//!
//! `--keys` names a file of `ACCESS_KEY_ID=` and `SECRET_ACCESS_KEY=` lines. `dry-run` reads every Actor into a
//! scratch file, loads it into a SQLite of its own (a copy) and says its size, its rows and what failed.
//! `move` sends one Actor's database to `--to` (its Durable Object's address) as messages: `begin`, `rows`, `finish`.
use anyhow::{Context, Result, bail};
use runtime::database::bucket::{Codec, S3Bucket};
use runtime::database::export::{self, Manifest, Unreadable};
use serde_json::{Value, json};
use std::collections::HashMap;

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next().context("list, dry-run or move")?;
    let mut flags = HashMap::new();
    while let Some(flag) = args.next() {
        flags.insert(flag.trim_start_matches("--").to_string(), args.next().with_context(|| format!("{flag} needs a value"))?);
    }
    let flag = |name: &str| flags.get(name).cloned().with_context(|| format!("--{name} is needed"));
    let keys = std::fs::read_to_string(flag("keys")?)?;
    let key = |name: &str| {
        keys.lines().find_map(|l| l.strip_prefix(&format!("{name}="))).map(|v| v.trim().to_string()).with_context(|| format!("no {name}="))
    };
    let bucket = S3Bucket::new(&flag("bucket")?, &key("ACCESS_KEY_ID")?, &key("SECRET_ACCESS_KEY")?)?;
    let root = flags.get("root").cloned().unwrap_or_default();
    match command.as_str() {
        "list" => {
            for prefix in export::actors(&bucket, &root)? {
                println!("{prefix}");
            }
        }
        "dry-run" => {
            let scratch = std::env::temp_dir().join(format!("data-move-{}", std::process::id()));
            std::fs::create_dir_all(&scratch)?;
            let (mut total, mut failed) = (0u64, 0u32);
            for prefix in export::actors(&bucket, &root)? {
                if flags.get("only").is_some_and(|app| !prefix.contains(&format!("/own/{app}/"))) {
                    continue;
                }
                let file = scratch.join("copy.sqlite");
                let started = std::time::Instant::now();
                match inspect(&bucket, &prefix, &file) {
                    Ok((read, manifest)) => {
                        let bytes = std::fs::metadata(&file)?.len();
                        total += bytes;
                        let rows: u64 = manifest.tables.iter().map(|t| t.rows).sum();
                        println!(
                            "{}",
                            json!({ "prefix": prefix, "ok": true, "snapshot": read.snapshot, "number": read.number, "entries": read.entries,
                                "bytes": bytes, "tables": manifest.tables.len(), "rows": rows, "user_version": manifest.user_version,
                                "alarm": manifest.alarm, "ms": started.elapsed().as_millis() })
                        );
                    }
                    Err(e) => {
                        failed += 1;
                        let why = match e.downcast_ref::<Unreadable>() {
                            Some(Unreadable::Encrypted) => "encrypted".to_string(),
                            _ => format!("{e:#}"),
                        };
                        println!("{}", json!({ "prefix": prefix, "ok": false, "why": why }));
                    }
                }
                let _ = std::fs::remove_file(&file);
            }
            let _ = std::fs::remove_dir_all(&scratch);
            println!("{}", json!({ "total_bytes": total, "failed": failed }));
        }
        "move" => {
            let prefix = flag("prefix")?;
            let to = flag("to")?;
            let token = std::fs::read_to_string(flag("token")?)?.trim().to_string();
            let scratch = std::env::temp_dir().join(format!("data-move-{}", std::process::id()));
            std::fs::create_dir_all(&scratch)?;
            let file = scratch.join("copy.sqlite");
            let result = (|| {
                let (read, manifest) = inspect(&bucket, &prefix, &file)?;
                let db = rusqlite::Connection::open(&file)?;
                let from = format!("{prefix}@{}:{}", read.number, &manifest.schema_sha256[..16]);
                let send = |message: Value| -> Result<Value> {
                    let mut res = ureq::post(&to)
                        .header("Authorization", format!("Bearer {token}"))
                        .header("Content-Type", "application/json")
                        .send(serde_json::to_vec(&message)?)?;
                    Ok(serde_json::from_str(&res.body_mut().read_to_string()?)?)
                };
                let began = send(json!({ "op": "begin", "from": from, "manifest": manifest }))?;
                if began["done"] == true {
                    return Ok(json!({ "prefix": prefix, "done": true, "from": from, "already": true }));
                }
                for table in &manifest.tables {
                    let next = began["next"][&table.name].as_u64().unwrap_or(0);
                    export::rows(&db, table, next, |m| send(json!({ "op": "rows", "from": from, "message": m })).map(|_| ()))?;
                }
                let finished = send(json!({ "op": "finish", "from": from }))?;
                if finished["ok"] != true {
                    bail!("the copy doesn't match: {finished}");
                }
                // What the source's log reached while this ran: entries it hasn't copied.
                let behind = export::read(&bucket, &prefix, &Codec::Plain, &scratch.join("again.sqlite"))?.number - read.number;
                Ok(json!({ "prefix": prefix, "done": true, "from": from, "behind": behind, "tables": manifest.tables.len() }))
            })();
            let _ = std::fs::remove_dir_all(&scratch);
            println!("{}", result?);
        }
        other => bail!("no command {other}"),
    }
    Ok(())
}

/// Reads the database into `file` and its manifest.
fn inspect(bucket: &S3Bucket, prefix: &str, file: &std::path::Path) -> Result<(export::Read, Manifest)> {
    let read = export::read(bucket, prefix, &Codec::Plain, file)?;
    let db = rusqlite::Connection::open(file)?;
    let manifest = export::manifest(&db)?;
    export::check(&manifest)?;
    // The dump, loaded into a SQLite of its own, is the same database.
    let copied = export::copy(&db, &manifest)?;
    if export::summary(&copied) != export::summary(&manifest) || copied.schema_sha256 != manifest.schema_sha256 || copied.user_version != manifest.user_version {
        bail!("its dump loads as a different database");
    }
    Ok((read, manifest))
}
