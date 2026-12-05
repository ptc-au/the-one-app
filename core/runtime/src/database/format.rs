//! Runtime-neutral bucket formats and hashes:
//! - Database log entries: CBOR (RFC 8949) + zstd (level 3). Native binary byte strings for 4 KB SQLite pages
//!   avoid JSON base64 bloat (+33%) and keep page bytes intact for zstd compression.
//! - Database snapshots: streaming zstd-compressed SQLite file (self-identifying via zstd magic `0xFD2FB528`,
//!   with transparent fallback for raw `"SQLite format 3\0"` during migration).
//! - Folder link tokens: URL-safe base64 JSON (`{ folder, key, mode, until }`).
//! - Runtime-neutral hashes (survey row 3): RFC 8785 Canonical JSON (JCS) + SHA-256.
use crate::database::lease::Entry;
use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

pub const LOG_FORMAT_VERSION: u8 = 1;
pub const ZSTD_MAGIC: [u8; 4] = [0x28, 0xB5, 0x2F, 0xFD];
pub const SQLITE_MAGIC: &[u8] = b"SQLite format 3\0";
pub const ZSTD_LEVEL: i32 = 3;

/// One entry in a database's bucket log (`log/<16-digit>`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogEntry {
    pub v: u8,
    /// Holder server key, or `None` when the lease was handed on.
    pub server: Option<String>,
    /// Database file size in pages (present on write entries).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u32>,
    /// Changed SQLite pages: `(1-based page number, raw page bytes)`.
    #[serde(default, skip_serializing_if = "Vec::is_empty", with = "serde_pages")]
    pub pages: Vec<(u32, Vec<u8>)>,
}

mod serde_pages {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use serde_bytes::{ByteBuf, Bytes};

    pub fn serialize<S: Serializer>(pages: &[(u32, Vec<u8>)], s: S) -> Result<S::Ok, S::Error> {
        let items: Vec<(u32, &Bytes)> = pages.iter().map(|(n, b)| (*n, Bytes::new(b))).collect();
        items.serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<(u32, Vec<u8>)>, D::Error> {
        let items: Vec<(u32, ByteBuf)> = Vec::deserialize(d)?;
        Ok(items.into_iter().map(|(n, b)| (n, b.into_vec())).collect())
    }
}

/// What one write changed: the database file's size in pages, and the pages it wrote by their numbers.
pub type Pages = (u32, Vec<(u32, Vec<u8>)>);

impl From<Entry<Pages>> for LogEntry {
    fn from(entry: Entry<Pages>) -> Self {
        match entry.write {
            Some((size, pages)) => Self { v: LOG_FORMAT_VERSION, server: entry.server, size: Some(size), pages },
            None => Self::lease(entry.server),
        }
    }
}

impl From<LogEntry> for Entry<Pages> {
    fn from(entry: LogEntry) -> Self {
        Self { server: entry.server, write: entry.size.map(|size| (size, entry.pages)) }
    }
}

impl LogEntry {
    pub fn lease(server: Option<String>) -> Self {
        Self { v: LOG_FORMAT_VERSION, server, size: None, pages: Vec::new() }
    }

    pub fn write(server: String, size: u32, pages: Vec<(u32, Vec<u8>)>) -> Self {
        Self { v: LOG_FORMAT_VERSION, server: Some(server), size: Some(size), pages }
    }

    /// Encodes as CBOR then compresses with zstd.
    pub fn encode(&self) -> Result<Vec<u8>> {
        let mut cbor = Vec::new();
        ciborium::into_writer(self, &mut cbor).context("encode log entry CBOR")?;
        zstd::stream::encode_all(cbor.as_slice(), ZSTD_LEVEL).context("compress log entry zstd")
    }

    /// Decompresses zstd then decodes CBOR.
    pub fn decode(bytes: &[u8]) -> Result<Self> {
        let cbor = zstd::stream::decode_all(bytes).context("decompress log entry zstd")?;
        let entry: Self = ciborium::from_reader(cbor.as_slice()).context("decode log entry CBOR")?;
        if entry.v != LOG_FORMAT_VERSION {
            bail!("unsupported log entry version {}", entry.v);
        }
        Ok(entry)
    }
}

/// Streams a SQLite database file into a zstd-compressed snapshot stream.
pub fn encode_snapshot<R: Read, W: Write>(mut reader: R, writer: W) -> Result<u64> {
    let mut encoder = zstd::stream::Encoder::new(writer, ZSTD_LEVEL).context("init zstd encoder")?;
    let n = std::io::copy(&mut reader, &mut encoder).context("compress snapshot")?;
    encoder.finish().context("finish zstd snapshot")?;
    Ok(n)
}

/// Streams a snapshot (zstd-compressed, or raw SQLite during migration) out to `writer`.
pub fn decode_snapshot<R: Read, W: Write>(mut reader: R, mut writer: W) -> Result<u64> {
    let mut header = [0u8; 4];
    let n = read_up_to(&mut reader, &mut header)?;
    if n == 0 {
        return Ok(0);
    }
    let chained = std::io::Cursor::new(header[..n].to_vec()).chain(reader);
    if n >= 4 && header == ZSTD_MAGIC {
        let mut decoder = zstd::stream::Decoder::new(chained).context("init zstd decoder")?;
        std::io::copy(&mut decoder, &mut writer).context("decompress snapshot")
    } else {
        std::io::copy(&mut { chained }, &mut writer).context("copy raw snapshot")
    }
}

fn read_up_to<R: Read>(reader: &mut R, buf: &mut [u8]) -> Result<usize> {
    let mut total = 0;
    while total < buf.len() {
        match reader.read(&mut buf[total..])? {
            0 => break,
            n => total += n,
        }
    }
    Ok(total)
}

/// Bucket key helpers, matching `Database.Log`'s 16-digit zero-padded numbering.
pub fn log_key(prefix: &str, number: u64) -> String {
    format!("{prefix}log/{number:016}")
}

pub fn snapshot_key(prefix: &str, number: u64) -> String {
    format!("{prefix}snapshot/{number:016}")
}

pub fn floor_key(prefix: &str) -> String {
    format!("{prefix}log/floor")
}

/// Parses the trailing 16-digit number from a `log/<n>` or `snapshot/<n>` key.
pub fn parse_numbered_key(key: &str) -> Option<u64> {
    key.rsplit('/').next()?.parse::<u64>().ok()
}

/// Folder bucket link token (replaces `Base.url_encode64(:erlang.term_to_binary({folder, key, mode, until}))`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderToken {
    pub folder: String,
    pub key: String,
    pub mode: String,
    pub until: i64,
}

impl FolderToken {
    pub fn encode(&self) -> Result<String> {
        let json = serde_json::to_vec(self).context("encode folder token")?;
        Ok(URL_SAFE_NO_PAD.encode(json))
    }

    pub fn decode(token: &str) -> Result<Self> {
        let bytes = URL_SAFE_NO_PAD.decode(token).context("decode folder token base64")?;
        serde_json::from_slice(&bytes).context("decode folder token JSON")
    }
}

/// RFC 8785 Canonical JSON (JCS): deterministic JSON serialization across runtimes.
/// Object keys are sorted by UTF-16 code unit order (RFC 8785 §3.2.3), no extraneous whitespace.
pub fn canonical_json(value: &serde_json::Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &serde_json::Value, out: &mut String) {
    match value {
        serde_json::Value::Null => out.push_str("null"),
        serde_json::Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
            } else if let Some(f) = n.as_f64() {
                if f == 0.0 {
                    out.push('0');
                } else {
                    out.push_str(&serde_json::to_string(&f).unwrap_or_else(|_| "0".into()));
                }
            }
        }
        serde_json::Value::String(s) => {
            out.push_str(&serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into()));
        }
        serde_json::Value::Array(arr) => {
            out.push('[');
            for (i, v) in arr.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(v, out);
            }
            out.push(']');
        }
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (i, (k, v)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).unwrap_or_else(|_| "\"\"".into()));
                out.push(':');
                write_canonical(v, out);
            }
            out.push('}');
        }
    }
}

fn sha256_jcs(value: &serde_json::Value) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(canonical_json(value).as_bytes());
    hasher.finalize().into()
}

/// Runtime-neutral version code hash (`apps/version.ex:72-74`): lowercase hex SHA-256 of JCS(files).
pub fn version_code_hash(files: &serde_json::Value) -> String {
    hex::encode(sha256_jcs(files))
}

/// Runtime-neutral `Writes.asked` hash (`writes.ex:368-369`): URL-safe base64 (no pad) SHA-256 of JCS([name, inputs]).
pub fn writes_asked_hash(name: &str, inputs: &serde_json::Value) -> String {
    let pair = serde_json::json!([name, inputs]);
    URL_SAFE_NO_PAD.encode(sha256_jcs(&pair))
}

/// Runtime-neutral tools list ETag (`mcp.ex:589`): URL-safe base64 (no pad) SHA-256 of JCS(tools).
pub fn tools_etag_hash(tools: &serde_json::Value) -> String {
    URL_SAFE_NO_PAD.encode(sha256_jcs(tools))
}

/// Runtime-neutral agent-skills fingerprint (`apps/agent-skills/server/agent_skills.ex:74`): lowercase hex SHA-256 of JCS(skills).
pub fn skills_fingerprint_hash(skills: &serde_json::Value) -> String {
    hex::encode(sha256_jcs(skills))
}
