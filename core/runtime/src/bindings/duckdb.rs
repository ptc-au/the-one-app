//! `env.TELEMETRY.query`: runs DuckDB SQL over the network's Iceberg telemetry tables in R2
//! (`opentelemetry_traces`, `opentelemetry_logs`, `opentelemetry_metrics`), using the pinned DuckDB CLI binary
//! (`duckdb.json`, fetched once and verified by SHA-256, like `cloudflared.json`) and the server's own R2 S3
//! credentials (`telemetry/tables.json` maps each table to its `__r2_data_catalog/<ns>/<tbl>` prefix).
use crate::database::bucket::{BucketStore, S3Bucket};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Instant;
use tokio::io::AsyncWriteExt;

const PIN: &str = include_str!("../../duckdb.json");

/// Runs `sql` against the network's Iceberg telemetry tables in `bucket`, returning `{ took_ms, results }`.
pub async fn query(home: PathBuf, bucket: Arc<S3Bucket>, sql: String) -> Result<Value, String> {
    let started = Instant::now();
    let bucket_for_meta = bucket.clone();
    let (tables, snapshots) = tokio::task::spawn_blocking(move || read_snapshots(&bucket_for_meta))
        .await
        .map_err(|e| format!("telemetry metadata task failed: {e}"))??;

    let binary = ensure_binary(&home).await?;
    let endpoint = bucket.bucket.base_url().host_str().unwrap_or_default();
    let port = bucket.bucket.base_url().port().map(|p| format!(":{p}")).unwrap_or_default();
    let endpoint = format!("{endpoint}{port}");
    let bucket_name = bucket.bucket.name();

    // Pipe setup + secret + views + lockdown + user statements on stdin so credentials never appear in argv.
    let mut script = format!(
        "SET TimeZone = 'UTC';\n\
         INSTALL iceberg; LOAD iceberg;\n\
         INSTALL httpfs; LOAD httpfs;\n\
         CREATE SECRET r2_s3 (\n\
           TYPE s3,\n\
           KEY_ID {key},\n\
           SECRET {secret},\n\
           ENDPOINT {endpoint},\n\
           URL_STYLE 'path',\n\
           REGION 'auto'\n\
         );\n",
        key = sql_lit(bucket.credentials.key()),
        secret = sql_lit(bucket.credentials.secret()),
        endpoint = sql_lit(&endpoint),
    );
    for (name, _) in &tables {
        if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        if let Some(meta) = snapshots.get(name) {
            let uri = format!("s3://{bucket_name}/{meta}");
            script.push_str(&format!(
                "CREATE OR REPLACE VIEW {name} AS SELECT * FROM iceberg_scan({});\n",
                sql_lit(&uri)
            ));
        } else {
            script.push_str(&format!(
                "CREATE OR REPLACE VIEW {name} AS SELECT CAST(NULL AS TIMESTAMP) AS timestamp WHERE false;\n"
            ));
        }
    }
    // Block reading local server files, then switch to JSON output right before user SQL.
    script.push_str("SET disabled_filesystems = 'LocalFileSystem';\n.mode json\n");
    for part in split_statements(&sql) {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        script.push_str(trimmed);
        script.push_str(";\n");
    }

    let mut child = tokio::process::Command::new(&binary)
        .arg("-batch")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("failed to start duckdb ({}): {e}", binary.display()))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(script.as_bytes()).await.map_err(|e| format!("duckdb stdin: {e}"))?;
        let _ = stdin.shutdown().await;
    }
    let output = child.wait_with_output().await.map_err(|e| format!("duckdb wait: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() { format!("duckdb exited with {}", output.status) } else { err });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut results = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('[') {
            continue;
        }
        let parsed: Vec<Map<String, Value>> = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if parsed.is_empty() {
            results.push(json!({ "columns": [], "rows": [] }));
        } else {
            let columns: Vec<String> = parsed[0].keys().cloned().collect();
            let rows: Vec<Value> = parsed
                .into_iter()
                .map(|obj| Value::Array(columns.iter().map(|c| obj.get(c).cloned().unwrap_or(Value::Null)).collect()))
                .collect();
            results.push(json!({ "columns": columns, "rows": rows }));
        }
    }

    Ok(json!({
        "took_ms": started.elapsed().as_millis() as u64,
        "results": results,
    }))
}

fn read_snapshots(bucket: &S3Bucket) -> Result<(BTreeMap<String, String>, BTreeMap<String, String>), String> {
    let Some((raw, _)) = bucket.read("telemetry/tables.json").map_err(|e| format!("read telemetry/tables.json: {e}"))?
    else {
        return Err("TELEMETRY_TABLES_MISSING".into());
    };
    let tables: BTreeMap<String, String> =
        serde_json::from_slice(&raw).map_err(|e| format!("parse telemetry/tables.json: {e}"))?;
    let mut snapshots = BTreeMap::new();
    for (name, prefix) in &tables {
        let dir = format!("{}/metadata/", prefix.trim_end_matches('/'));
        let keys = bucket.list(&dir).map_err(|e| format!("list {dir}: {e}"))?;
        let mut best: Option<(u64, String)> = None;
        for key in keys {
            if !key.ends_with(".metadata.json") {
                continue;
            }
            let file = key.rsplit('/').next().unwrap_or("");
            let seq = file.split('-').next().and_then(|n| n.parse::<u64>().ok()).unwrap_or(0);
            if best.as_ref().is_none_or(|(b, _)| seq >= *b) {
                best = Some((seq, key));
            }
        }
        if let Some((_, key)) = best {
            snapshots.insert(name.clone(), key);
        }
    }
    Ok((tables, snapshots))
}

async fn ensure_binary(home: &Path) -> Result<PathBuf, String> {
    let pin: Value = serde_json::from_str(PIN).map_err(|e| format!("bad duckdb.json: {e}"))?;
    let version = pin["version"].as_str().ok_or("duckdb.json missing version")?;
    let key = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    let build = pin["builds"].get(&key).ok_or_else(|| format!("no pinned duckdb build for {key}"))?;
    let file = build["file"].as_str().ok_or("duckdb.json missing file")?;
    let sha256 = build["sha256"].as_str().ok_or("duckdb.json missing sha256")?;
    let dest = home.join("duckdb").join(version).join("duckdb");
    if dest.is_file() {
        return Ok(dest);
    }
    let url = format!("https://github.com/duckdb/duckdb/releases/download/{version}/{file}");
    let web = client::web().map_err(|e| format!("tls: {e}"))?;
    let bytes = web
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("download {url}: {e}"))?
        .error_for_status()
        .map_err(|e| format!("download {url}: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("read {url}: {e}"))?;
    let actual = hex::encode(Sha256::digest(&bytes));
    if actual != sha256 {
        return Err(format!("{url} sha256 mismatch: expected {sha256}, got {actual}"));
    }
    let dest_clone = dest.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let parent = dest_clone.parent().ok_or("bad duckdb path")?;
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
        let tmp = parent.join(format!("duckdb.tmp.{}", std::process::id()));
        let gz = flate2::read::GzDecoder::new(std::io::Cursor::new(&bytes));
        let mut archive = tar::Archive::new(gz);
        let mut extracted = false;
        for entry in archive.entries().map_err(|e| format!("tar entries: {e}"))? {
            let mut entry = entry.map_err(|e| format!("tar entry: {e}"))?;
            let path = entry.path().map_err(|e| format!("tar path: {e}"))?;
            if path.file_name().and_then(|n| n.to_str()) == Some("duckdb") {
                entry.unpack(&tmp).map_err(|e| format!("unpack duckdb: {e}"))?;
                extracted = true;
                break;
            }
        }
        if !extracted {
            return Err("duckdb binary not found in archive".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("chmod duckdb: {e}"))?;
        }
        std::fs::rename(&tmp, &dest_clone).map_err(|e| format!("rename duckdb: {e}"))?;
        Ok(())
    })
    .await
    .map_err(|e| format!("extract duckdb task: {e}"))??;
    Ok(dest)
}

fn sql_lit(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

fn split_statements(sql: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let bytes = sql.as_bytes();
    let mut start = 0;
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut in_line_comment = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_line_comment {
            if b == b'\n' {
                in_line_comment = false;
            }
        } else if in_single {
            if b == b'\'' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    i += 1;
                } else {
                    in_single = false;
                }
            }
        } else if in_double {
            if b == b'"' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 1;
                } else {
                    in_double = false;
                }
            }
        } else if b == b'-' && i + 1 < bytes.len() && bytes[i + 1] == b'-' {
            in_line_comment = true;
            i += 1;
        } else if b == b'\'' {
            in_single = true;
        } else if b == b'"' {
            in_double = true;
        } else if b == b';' {
            parts.push(&sql[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    if start < sql.len() {
        parts.push(&sql[start..]);
    }
    parts
}
