//! Converts Erlang-term bucket data to the runtime-neutral format and recomputes JCS hashes:
//! - `log/<16-digit>`: Erlang `term_to_binary(entry, [:compressed])` (`eetf`) -> CBOR + zstd (`LogEntry`)
//! - `snapshot/<16-digit>`: raw SQLite file -> streaming zstd snapshot
//! - folder link tokens (`bucket/folder.ex:130,169`): `{folder, key, mode, until}` ETF -> URL-safe base64 JSON
//! - runtime-neutral hashes (survey row 3): `version`, `asked`, `etag`, `skills` via RFC 8785 JCS + SHA-256.
//!
//! Usage:
//!   convert bucket --from <src-dir> --to <dst-dir> [--dry-run]
//!   convert token <base64-erlang-token>
//!   convert hash <version|asked|etag|skills> [json-file]
use anyhow::{Context, Result, anyhow, bail};
use base64::{Engine as _, engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD}};
use eetf::Term;
use runtime::database::bucket::{BucketStore, S3Bucket};
use runtime::database::format::{
    FolderToken, LogEntry, SQLITE_MAGIC, ZSTD_MAGIC, encode_snapshot, parse_numbered_key,
    skills_fingerprint_hash, tools_etag_hash, version_code_hash, writes_asked_hash,
};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("bucket") => cmd_bucket(&args[1..]),
        Some("token") => cmd_token(&args[1..]),
        Some("hash") => cmd_hash(&args[1..]),
        _ => {
            eprintln!(
                "Usage:\n  convert bucket --from <src-dir> --to <dst-dir> [--dry-run]\n  convert token <base64-erlang-token>\n  convert hash <version|asked|etag|skills> [json-file]"
            );
            std::process::exit(2);
        }
    }
}

#[derive(Default, Debug)]
struct Stats {
    logs_converted: u64,
    logs_already_new: u64,
    logs_skipped: u64,
    snapshots_converted: u64,
    snapshots_already_zstd: u64,
    copied_other: u64,
    bytes_before: u64,
    bytes_after: u64,
}

fn cmd_bucket(args: &[String]) -> Result<()> {
    let mut from: Option<PathBuf> = None;
    let mut from_s3: Option<String> = None;
    let mut prefix = String::new();
    let mut to: Option<PathBuf> = None;
    let mut dry_run = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--from" => {
                i += 1;
                from = args.get(i).map(PathBuf::from);
            }
            "--from-s3" => {
                i += 1;
                from_s3 = args.get(i).cloned();
            }
            "--prefix" => {
                i += 1;
                prefix = args.get(i).cloned().unwrap_or_default();
            }
            "--to" => {
                i += 1;
                to = args.get(i).map(PathBuf::from);
            }
            "--dry-run" => dry_run = true,
            other => bail!("unknown flag: {other}"),
        }
        i += 1;
    }
    let to = if dry_run { to } else { Some(to.ok_or_else(|| anyhow!("missing --to <dst-dir>"))?) };

    let mut stats = Stats::default();
    if let Some(url) = from_s3 {
        let access_key = std::env::var("AWS_ACCESS_KEY_ID").context("AWS_ACCESS_KEY_ID env var required for --from-s3")?;
        let secret_key = std::env::var("AWS_SECRET_ACCESS_KEY").context("AWS_SECRET_ACCESS_KEY env var required for --from-s3")?;
        let s3 = S3Bucket::new(&url, &access_key, &secret_key)?;
        for key in s3.list(&prefix)? {
            let Some((raw, _)) = s3.read(&key)? else { continue };
            let dst_path = to.as_deref().map(|r| r.join(&key));
            convert_blob(&key, &raw, dst_path.as_deref(), dry_run, &mut stats)?;
        }
    } else {
        let from = from.ok_or_else(|| anyhow!("missing --from <src-dir> or --from-s3 <url>"))?;
        walk_and_convert(&from, &from, to.as_deref(), dry_run, &mut stats)?;
    }

    println!(
        "logs converted: {}, already new: {}, skipped (e.g. encrypted/non-ETF): {}",
        stats.logs_converted, stats.logs_already_new, stats.logs_skipped
    );
    println!(
        "snapshots converted: {}, already zstd: {}",
        stats.snapshots_converted, stats.snapshots_already_zstd
    );
    println!("other files copied: {}", stats.copied_other);
    println!(
        "converted bytes: {} -> {} ({:.1}%)",
        stats.bytes_before,
        stats.bytes_after,
        if stats.bytes_before > 0 {
            (stats.bytes_after as f64 / stats.bytes_before as f64) * 100.0
        } else {
            100.0
        }
    );
    Ok(())
}

fn walk_and_convert(dir: &Path, root: &Path, dst_root: Option<&Path>, dry_run: bool, stats: &mut Stats) -> Result<()> {
    for entry in fs::read_dir(dir).with_context(|| format!("read dir {}", dir.display()))? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            walk_and_convert(&path, root, dst_root, dry_run, stats)?;
            continue;
        }
        let rel = path.strip_prefix(root)?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let dst_path = dst_root.map(|r| r.join(rel));

        let raw = fs::read(&path)?;
        convert_blob(&rel_str, &raw, dst_path.as_deref(), dry_run, stats)?;
    }
    Ok(())
}

fn convert_blob(rel_str: &str, raw: &[u8], dst_path: Option<&Path>, dry_run: bool, stats: &mut Stats) -> Result<()> {
    if is_log_entry(rel_str) {
        if raw.starts_with(&ZSTD_MAGIC) && LogEntry::decode(raw).is_ok() {
            stats.logs_already_new += 1;
            write_if_not_dry(dst_path, dry_run, raw)?;
        } else if let Ok(log_entry) = decode_erlang_log_entry(raw) {
            let encoded = log_entry.encode()?;
            stats.logs_converted += 1;
            stats.bytes_before += raw.len() as u64;
            stats.bytes_after += encoded.len() as u64;
            write_if_not_dry(dst_path, dry_run, &encoded)?;
        } else {
            stats.logs_skipped += 1;
            write_if_not_dry(dst_path, dry_run, raw)?;
        }
    } else if is_snapshot(rel_str) {
        if raw.len() >= 4 && raw[..4] == ZSTD_MAGIC {
            stats.snapshots_already_zstd += 1;
            write_if_not_dry(dst_path, dry_run, raw)?;
        } else if raw.len() >= SQLITE_MAGIC.len() && &raw[..SQLITE_MAGIC.len()] == SQLITE_MAGIC {
            let mut out = Vec::new();
            encode_snapshot(Cursor::new(raw), &mut out)?;
            stats.snapshots_converted += 1;
            stats.bytes_before += raw.len() as u64;
            stats.bytes_after += out.len() as u64;
            write_if_not_dry(dst_path, dry_run, &out)?;
        } else {
            stats.copied_other += 1;
            write_if_not_dry(dst_path, dry_run, raw)?;
        }
    } else {
        stats.copied_other += 1;
        write_if_not_dry(dst_path, dry_run, raw)?;
    }
    Ok(())
}

fn write_if_not_dry(dst: Option<&Path>, dry_run: bool, bytes: &[u8]) -> Result<()> {
    if !dry_run
        && let Some(dp) = dst
    {
        if let Some(p) = dp.parent() {
            fs::create_dir_all(p)?;
        }
        fs::write(dp, bytes)?;
    }
    Ok(())
}

fn is_log_entry(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    parts.len() >= 2 && parts[parts.len() - 2] == "log" && parse_numbered_key(rel).is_some()
}

fn is_snapshot(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    parts.len() >= 2 && parts[parts.len() - 2] == "snapshot" && parse_numbered_key(rel).is_some()
}

/// Decodes an Erlang External Term Format database log entry (`Database.Log.write/3`):
/// `%{server: binary | nil, size: integer, pages: [{integer, binary}]}`.
pub fn decode_erlang_log_entry(bytes: &[u8]) -> Result<LogEntry> {
    let term = Term::decode(Cursor::new(bytes)).context("decode ETF log entry")?;
    let Term::Map(map) = term else {
        bail!("expected ETF map for log entry");
    };

    let mut server: Option<String> = None;
    let mut size: Option<u32> = None;
    let mut pages: Vec<(u32, Vec<u8>)> = Vec::new();

    for (k, v) in map.map {
        let key = match k {
            Term::Atom(a) => a.name,
            Term::Binary(b) => String::from_utf8(b.bytes)?,
            _ => continue,
        };
        match key.as_str() {
            "server" => match v {
                Term::Atom(a) if a.name == "nil" => server = None,
                Term::Binary(b) => server = Some(String::from_utf8(b.bytes)?),
                other => bail!("unexpected server term: {other:?}"),
            },
            "size" => size = Some(term_to_u32(&v)?),
            "pages" => {
                let Term::List(list) = v else {
                    bail!("expected ETF list for pages");
                };
                for item in list.elements {
                    let Term::Tuple(tuple) = item else {
                        bail!("expected ETF tuple for page");
                    };
                    if tuple.elements.len() != 2 {
                        bail!("expected 2-tuple for page");
                    }
                    let num = term_to_u32(&tuple.elements[0])?;
                    let Term::Binary(data) = &tuple.elements[1] else {
                        bail!("expected ETF binary for page data");
                    };
                    pages.push((num, data.bytes.clone()));
                }
            }
            _ => {}
        }
    }

    Ok(match size {
        Some(sz) => LogEntry::write(server.unwrap_or_default(), sz, pages),
        None => LogEntry::lease(server),
    })
}

fn term_to_u32(term: &Term) -> Result<u32> {
    match term {
        Term::FixInteger(i) => u32::try_from(i.value).context("u32 out of range"),
        Term::BigInteger(b) => b.value.to_string().parse::<u32>().context("big int u32"),
        other => bail!("expected integer, got {other:?}"),
    }
}

fn term_to_i64(term: &Term) -> Result<i64> {
    match term {
        Term::FixInteger(i) => Ok(i.value as i64),
        Term::BigInteger(b) => b.value.to_string().parse::<i64>().context("big int i64"),
        other => bail!("expected integer, got {other:?}"),
    }
}

/// Decodes an Erlang folder link token (`bucket/folder.ex:130,169`):
/// `Base.url_encode64(:erlang.term_to_binary({folder, key, mode, until}))`
/// and prints the new URL-safe base64 JSON token.
fn cmd_token(args: &[String]) -> Result<()> {
    let raw_b64 = args.first().ok_or_else(|| anyhow!("missing <base64-erlang-token>"))?;
    let bytes = URL_SAFE
        .decode(raw_b64)
        .or_else(|_| URL_SAFE_NO_PAD.decode(raw_b64))
        .context("decode base64 token")?;
    let term = Term::decode(Cursor::new(bytes)).context("decode ETF folder token")?;
    let Term::Tuple(t) = term else {
        bail!("expected 4-tuple for folder token");
    };
    if t.elements.len() != 4 {
        bail!("expected 4 elements in folder token tuple, got {}", t.elements.len());
    }
    let folder = match &t.elements[0] {
        Term::Binary(b) => String::from_utf8(b.bytes.clone())?,
        other => bail!("expected binary folder, got {other:?}"),
    };
    let key = match &t.elements[1] {
        Term::Binary(b) => String::from_utf8(b.bytes.clone())?,
        other => bail!("expected binary key, got {other:?}"),
    };
    let mode = match &t.elements[2] {
        Term::Atom(a) => a.name.clone(),
        Term::Binary(b) => String::from_utf8(b.bytes.clone())?,
        other => bail!("expected atom/binary mode, got {other:?}"),
    };
    let until = term_to_i64(&t.elements[3])?;
    let token = FolderToken { folder, key, mode, until };
    println!("{}", token.encode()?);
    Ok(())
}

/// Recomputes any of the 4 runtime-neutral hashes (survey row 3) using RFC 8785 JCS + SHA-256.
fn cmd_hash(args: &[String]) -> Result<()> {
    let kind = args.first().map(String::as_str).ok_or_else(|| anyhow!("missing hash kind"))?;
    let input = match args.get(1) {
        Some(path) => fs::read_to_string(path)?,
        None => {
            let mut buf = String::new();
            std::io::stdin().read_to_string(&mut buf)?;
            buf
        }
    };
    let val: serde_json::Value = serde_json::from_str(&input).context("parse input JSON")?;
    let hash = match kind {
        "version" => version_code_hash(&val),
        "asked" => {
            let name = val["name"].as_str().ok_or_else(|| anyhow!("asked input needs {{\"name\": ..., \"inputs\": ...}}"))?;
            writes_asked_hash(name, &val["inputs"])
        }
        "etag" => tools_etag_hash(&val),
        "skills" => skills_fingerprint_hash(&val),
        other => bail!("unknown hash kind: {other} (expected version|asked|etag|skills)"),
    };
    println!("{hash}");
    Ok(())
}
