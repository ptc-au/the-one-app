//! Restoring a whole network from a backup, on any machine and with no network running: `one restore`. The
//! backups app writes a backup (`apps/backups`), and this reads one with nothing but where it went.
//!
//! A destination holds `objects/<id>`, each one blob of the network's bucket as it is, and `backups/<name>`, each a
//! backup's list of blobs: a JSON object whose `blobs` are each a blob's `key` in the bucket, the `object` holding it, its `size` and its
//! `sha256`. The name is when the backup was made, in milliseconds since 1970, so the newest is the last.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use std::{env, fs};

use anyhow::{Context, Result, bail};
use futures_util::future::try_join_all;
use iroh_base::{PublicKey, Signature};
use rusty_s3::actions::{GetObject, ListObjectsV2, PutObject, S3Action};
use rusty_s3::{Bucket, Credentials, UrlStyle};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Usage or argument error from `one restore`, treated as `Refused` by the CLI.
#[derive(Debug)]
pub struct UsageError(pub String);

impl std::fmt::Display for UsageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for UsageError {}

fn usage_error(message: impl Into<String>) -> anyhow::Error {
    anyhow::Error::new(UsageError(message.into()))
}

const USAGE: &str = "one restore --from <destination> [--to <bucket>] [--d1 <file.sql> (--edge-key <hex> | --recovery-key-from <file>)] [--edge-secret-out <file>] [--backup <name>]\n\n\
    Restores a whole network from a backup into an empty bucket, with no network running, or carries on with one that\n\
    was cut short, into the bucket it was restoring. With --d1 <file.sql>, verifies the edge's signed sign-in D1\n\
    snapshot (network/own/sign-in/accounts.json) against --edge-key or an owner's recovery key (--recovery-key-from)\n\
    and writes SQL that recreates sign-in's D1 tables (`wrangler d1 execute network-sign-in --remote --file <file.sql>`).\n\
    With --edge-secret-out <file> and --recovery-key-from <file>, also unwraps the backed-up edge wrapping key\n\
    (network/own/sign-in/edge-secret.json) and writes EDGE_SECRET=... (mode 0600, never printed) for Worker restore.\n\
    A destination or a bucket is a folder, or S3-compatible storage as https://<endpoint>/<bucket>[/<folder>], whose\n\
    keys are in the file --from-keys or --to-keys names, as ACCESS_KEY_ID=... and SECRET_ACCESS_KEY=... lines (the\n\
    presigner's `secrets` has them). --backup names one of the destination's backups, the newest if left out, and with\n\
    --list the destination's backups are listed instead.";

/// Sign-in's D1 snapshot blob key, signing prefix, and non-secret durable tables/columns (`apps/sign-in/edge/auth.ts`).
const SIGN_IN_SNAPSHOT: &str = "network/own/sign-in/accounts.json";
const SNAPSHOT_PREFIX: &str = "one/sign-in/snapshot/1\n";
const EDGE_SECRET_BACKUP: &str = "network/own/sign-in/edge-secret.json";
const EDGE_SECRET_PREFIX: &str = "one/sign-in/edge-secret/1\n";
const KEPT: &[(&str, &[&str])] = &[
    ("user", &["id", "name", "email", "emailVerified", "image", "createdAt", "updatedAt", "called", "was", "keyed", "googleSince"]),
    ("owner", &["userId", "createdAt"]),
    ("passkey", &["id", "name", "publicKey", "userId", "credentialID", "counter", "deviceType", "backedUp", "transports", "createdAt", "aaguid", "prfKey", "encryptedKey", "replaces", "device"]),
    ("device", &["id", "userId", "kind", "name", "createdAt", "command"]),
    ("grant", &["id", "userId", "device", "tool", "arguments", "name", "createdAt"]),
    ("setting", &["name", "value"]),
    ("vaultWaiting", &["artifact", "since"]),
];

/// How long a signed request to S3-compatible storage works for.
const SIGNED_FOR: Duration = Duration::from_secs(300);
/// How many blobs are fetched at once.
const AT_ONCE: usize = 16;

#[derive(Deserialize)]
struct Listed {
    blobs: Vec<Blob>,
}

#[derive(Deserialize, Clone)]
struct Blob {
    key: String,
    object: String,
    size: u64,
    sha256: String,
}

#[derive(Deserialize)]
struct SnapshotEnvelope {
    version: u8,
    edge: String,
    payload: String,
    signature: String,
}

#[derive(Deserialize)]
struct Chosen {
    epoch: u64,
    slots: BTreeMap<String, String>,
    signature: String,
    signer: String,
}

/// Where blobs are: a folder, or a bucket of S3-compatible storage with a folder in it.
enum Destination {
    Folder(PathBuf),
    S3 { bucket: Box<Bucket>, credentials: Credentials, folder: String },
}

impl Destination {
    fn at(address: &str, keys: Option<&String>) -> Result<Self> {
        if !(address.starts_with("https://") || address.starts_with("http://")) {
            return Ok(Self::Folder(PathBuf::from(address)));
        }
        let url: url::Url = address.parse().map_err(|_| usage_error(format!("{address} isn't an address")))?;
        let mut parts = url.path().trim_matches('/').splitn(2, '/');
        let name =
            parts.next().filter(|name| !name.is_empty()).ok_or_else(|| usage_error("an address names its bucket after the host"))?;
        let folder = parts.next().map(|folder| format!("{}/", folder.trim_end_matches('/'))).unwrap_or_default();
        let keys = keys.ok_or_else(|| usage_error(format!("{address} needs its keys: --from-keys or --to-keys")))?;
        let text = fs::read_to_string(keys).map_err(|err| usage_error(format!("couldn't read {keys}: {err}")))?;
        let value = |name: &str| {
            text.lines()
                .find_map(|line| line.trim().strip_prefix(name)?.strip_prefix('=').map(str::trim))
                .map(str::to_owned)
        };
        let credentials = Credentials::new(
            value("ACCESS_KEY_ID").ok_or_else(|| usage_error(format!("{keys} has no ACCESS_KEY_ID line")))?,
            value("SECRET_ACCESS_KEY").ok_or_else(|| usage_error(format!("{keys} has no SECRET_ACCESS_KEY line")))?,
        );
        let endpoint: url::Url = format!("{}://{}", url.scheme(), url.authority()).parse()?;
        let region = env::var("AWS_REGION").unwrap_or_else(|_| "auto".to_owned());
        Ok(Self::S3 {
            bucket: Box::new(Bucket::new(endpoint, UrlStyle::Path, name.to_owned(), region)?),
            credentials,
            folder,
        })
    }

    async fn get(&self, name: &str) -> Result<Option<Vec<u8>>> {
        match self {
            Self::Folder(folder) => match fs::read(folder.join(name)) {
                Ok(data) => Ok(Some(data)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error).with_context(|| format!("couldn't read {name}")),
            },
            Self::S3 { bucket, credentials, folder } => {
                let url = GetObject::new(bucket, Some(credentials), &format!("{folder}{name}")).sign(SIGNED_FOR);
                let got = client::web()?.get(url).send().await?;
                match got.status().as_u16() {
                    200 => Ok(Some(got.bytes().await?.to_vec())),
                    404 => Ok(None),
                    status => bail!("the storage answered {status} for {name}"),
                }
            }
        }
    }

    async fn put(&self, name: &str, data: Vec<u8>) -> Result<()> {
        match self {
            Self::Folder(folder) => {
                let file = folder.join(name);
                fs::create_dir_all(file.parent().context("a blob is in a folder")?)?;
                fs::write(&file, data).with_context(|| format!("couldn't write {}", file.display()))
            }
            Self::S3 { bucket, credentials, folder } => {
                let url = PutObject::new(bucket, Some(credentials), &format!("{folder}{name}")).sign(SIGNED_FOR);
                let put = client::web()?.put(url).body(data).send().await?;
                if !put.status().is_success() {
                    bail!("the storage answered {} for {name}", put.status())
                }
                Ok(())
            }
        }
    }

    /// The names that start with `prefix`, in order.
    async fn list(&self, prefix: &str) -> Result<Vec<String>> {
        match self {
            Self::Folder(folder) => {
                let mut names = Vec::new();
                files(folder, folder, &mut names)?;
                names.retain(|name| name.starts_with(prefix));
                names.sort();
                Ok(names)
            }
            Self::S3 { bucket, credentials, folder } => {
                let (mut names, mut next) = (Vec::new(), None::<String>);
                loop {
                    let mut action = ListObjectsV2::new(bucket, Some(credentials));
                    action.with_prefix(format!("{folder}{prefix}"));
                    if let Some(next) = &next {
                        action.with_continuation_token(next.clone());
                    }
                    let got = client::web()?.get(action.sign(SIGNED_FOR)).send().await?;
                    if !got.status().is_success() {
                        bail!("the storage answered {} to a list", got.status())
                    }
                    let listed = ListObjectsV2::parse_response(&got.text().await?)?;
                    names.extend(
                        listed
                            .contents
                            .into_iter()
                            .filter_map(|object| object.key.strip_prefix(folder.as_str()).map(str::to_owned)),
                    );
                    match listed.next_continuation_token {
                        Some(token) => next = Some(token),
                        None => return Ok(names),
                    }
                }
            }
        }
    }
}

fn files(root: &Path, at: &Path, names: &mut Vec<String>) -> Result<()> {
    let entries = match fs::read_dir(at) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        entries => entries.with_context(|| format!("couldn't read {}", at.display()))?,
    };
    for entry in entries {
        let path = entry?.path();
        // What starts with a dot is a folder bucket's own, and no blob.
        if path.file_name().is_some_and(|name| name.to_string_lossy().starts_with('.')) {
            continue;
        }
        if path.is_dir() {
            files(root, &path, names)?;
        } else {
            names.push(path.strip_prefix(root)?.iter().map(|part| part.to_string_lossy()).collect::<Vec<_>>().join("/"));
        }
    }
    Ok(())
}

fn size(bytes: u64) -> String {
    match bytes {
        bytes if bytes < 1_000 => format!("{bytes} bytes"),
        bytes if bytes < 1_000_000 => format!("{:.1} KB", bytes as f64 / 1e3),
        bytes if bytes < 1_000_000_000 => format!("{:.1} MB", bytes as f64 / 1e6),
        bytes => format!("{:.2} GB", bytes as f64 / 1e9),
    }
}

async fn fetch_blob(from: &Destination, blob: &Blob) -> Result<Vec<u8>> {
    let data = from.get(&format!("objects/{}", blob.object)).await?;
    let data = data.with_context(|| format!("{} is missing from the backup", blob.key))?;
    if data_encoding::HEXLOWER.encode(&Sha256::digest(&data)) != blob.sha256 {
        bail!("{} isn't what was backed up: the backup was changed", blob.key)
    }
    Ok(data)
}

fn parse_signature(hex: &str) -> Result<Signature> {
    let bytes = data_encoding::HEXLOWER_PERMISSIVE.decode(hex.as_bytes()).context("invalid Ed25519 signature hex")?;
    let bytes: [u8; 64] = bytes.try_into().map_err(|_| anyhow::anyhow!("Ed25519 signature must be 64 bytes"))?;
    Ok(Signature::from_bytes(&bytes))
}

fn sql_literal(value: &Value) -> Result<String> {
    match value {
        Value::Null => Ok("NULL".to_owned()),
        Value::Bool(b) => Ok(if *b { "1" } else { "0" }.to_owned()),
        Value::Number(n) => Ok(n.to_string()),
        Value::String(s) => {
            if s.contains('\0') {
                bail!("snapshot string contains a NUL byte")
            }
            Ok(format!("'{}'", s.replace('\'', "''")))
        }
        _ => bail!("snapshot column value must be a scalar SQLite value"),
    }
}

/// Verifies `network/own/sign-in/accounts.json` against `--edge-key` and/or `--recovery-key-from` (via a signed
/// `keys/chosen` blob in the backup), returning the verified SQL to recreate D1's tables and row counts per table.
async fn verify_and_render_d1(
    from: &Destination,
    blobs: &[Blob],
    edge_key_flag: Option<&String>,
    recovery_key_from: Option<&String>,
) -> Result<(String, String, Vec<(&'static str, usize)>)> {
    if edge_key_flag.is_none() && recovery_key_from.is_none() {
        bail!("Restoring sign-in's D1 tables requires --edge-key <hex> or --recovery-key-from <file> to verify the snapshot.")
    }
    let snapshot_blob = blobs
        .iter()
        .find(|blob| blob.key == SIGN_IN_SNAPSHOT)
        .with_context(|| format!("This backup has no sign-in D1 snapshot ({SIGN_IN_SNAPSHOT})."))?;
    let raw = fetch_blob(from, snapshot_blob).await?;
    let envelope: SnapshotEnvelope = serde_json::from_slice(&raw)
        .context("network/own/sign-in/accounts.json is not a signed snapshot (unsigned or malformed)")?;
    if envelope.version != 1 {
        bail!("Unsupported sign-in snapshot version {}", envelope.version);
    }
    let snapshot_edge: PublicKey = envelope
        .edge
        .to_ascii_lowercase()
        .parse()
        .context("network/own/sign-in/accounts.json has an invalid edge public key")?;
    let edge_hex = snapshot_edge.to_string();

    if let Some(given) = edge_key_flag {
        let expected: PublicKey = given.trim().to_ascii_lowercase().parse().context("--edge-key is not a 64-hex Ed25519 public key")?;
        if expected != snapshot_edge {
            bail!(
                "Sign-in snapshot was signed by edge {}…, not --edge-key {}…: refusing untrusted snapshot.",
                &edge_hex[..8],
                &expected.to_string()[..8]
            );
        }
    }

    if let Some(path) = recovery_key_from {
        let text = fs::read_to_string(path).with_context(|| format!("couldn't read {path}"))?;
        let owner_key = encryption::cipher::recovered(text.trim())?;
        let expected_signer = encryption::cipher::signer(&owner_key).public();
        let mut attested = false;
        for blob in blobs.iter().filter(|blob| blob.key.ends_with("/keys/chosen")) {
            let Some(artifact) = blob.key.strip_suffix("/keys/chosen") else { continue };
            let bytes = fetch_blob(from, blob).await?;
            let Ok(chosen) = serde_json::from_slice::<Chosen>(&bytes) else { continue };
            if !chosen.signer.eq_ignore_ascii_case(&expected_signer.to_string()) {
                continue;
            }
            let Ok(sig) = parse_signature(&chosen.signature) else { continue };
            let mut servers: Vec<&str> = chosen.slots.keys().map(String::as_str).collect();
            servers.sort();
            let message = format!("one/encryption/1/servers\n{artifact}\n{}\n{}", chosen.epoch, servers.join("\n"));
            if expected_signer.verify(message.as_bytes(), &sig).is_ok()
                && servers.iter().any(|server| server.eq_ignore_ascii_case(&edge_hex))
            {
                attested = true;
                break;
            }
        }
        if !attested {
            bail!(
                "No keys/chosen blob signed by that recovery key attests edge {}…: refusing untrusted snapshot.",
                &edge_hex[..8]
            );
        }
    }

    let sig = parse_signature(&envelope.signature).context("sign-in snapshot signature is malformed")?;
    let signed_bytes = format!("{SNAPSHOT_PREFIX}{}", envelope.payload);
    snapshot_edge
        .verify(signed_bytes.as_bytes(), &sig)
        .context("Sign-in snapshot signature verification failed: refusing forged or tampered snapshot")?;

    let tables: BTreeMap<String, Vec<BTreeMap<String, Value>>> =
        serde_json::from_str(&envelope.payload).context("sign-in snapshot payload is not a table map")?;
    let allowed_tables: std::collections::HashSet<&str> = KEPT.iter().map(|(name, _)| *name).collect();
    for table in tables.keys() {
        if !allowed_tables.contains(table.as_str()) {
            bail!("sign-in snapshot contains disallowed table {table:?}");
        }
    }

    let mut sql = String::new();
    let mut counts = Vec::with_capacity(KEPT.len());
    for (table, allowed_columns) in KEPT {
        let rows = tables.get(*table).map(Vec::as_slice).unwrap_or(&[]);
        counts.push((*table, rows.len()));
        for row in rows {
            for column in row.keys() {
                if !allowed_columns.contains(&column.as_str()) {
                    bail!("sign-in snapshot table {table:?} contains disallowed column {column:?}");
                }
            }
            let present: Vec<&str> = allowed_columns.iter().copied().filter(|col| row.contains_key(*col)).collect();
            if present.is_empty() {
                bail!("sign-in snapshot table {table:?} has an empty row");
            }
            let cols = present.iter().map(|col| format!("\"{col}\"")).collect::<Vec<_>>().join(", ");
            let vals = present
                .iter()
                .map(|col| sql_literal(&row[*col]))
                .collect::<Result<Vec<_>>>()?
                .join(", ");
            sql.push_str(&format!("INSERT INTO \"{table}\" ({cols}) VALUES ({vals});\n"));
        }
    }

    Ok((edge_hex, sql, counts))
}

#[derive(Deserialize)]
struct EdgeSecretPayload {
    version: u8,
    edge: String,
    check: String,
    signer: String,
    sha256: String,
    sealed: String,
}

/// Verifies `network/own/sign-in/edge-secret.json` against `expected_edge` and unwraps `EDGE_SECRET` with the network's
/// recovery key. Cryptographically checks that `HKDF-SHA256(secret, "one/edge-signs/1")` derives `expected_edge`.
/// Returns `(secret_string, sha256_prefix_16)` without ever logging or printing the secret.
async fn verify_and_unwrap_edge_secret(
    from: &Destination,
    blobs: &[Blob],
    expected_edge: Option<&PublicKey>,
    recovery_key_from: &str,
) -> Result<(String, String, String)> {
    let text = fs::read_to_string(recovery_key_from).with_context(|| format!("couldn't read {recovery_key_from}"))?;
    let owner_key = encryption::cipher::recovered(text.trim())?;
    let blob = blobs
        .iter()
        .find(|b| b.key == EDGE_SECRET_BACKUP)
        .with_context(|| format!("This backup has no wrapped edge secret ({EDGE_SECRET_BACKUP})."))?;
    let raw = fetch_blob(from, blob).await?;
    let envelope: SnapshotEnvelope = serde_json::from_slice(&raw)
        .context("network/own/sign-in/edge-secret.json is not a signed envelope")?;
    if envelope.version != 1 {
        bail!("Unsupported edge-secret backup version {}", envelope.version);
    }
    let edge_pub: PublicKey = envelope
        .edge
        .to_ascii_lowercase()
        .parse()
        .context("edge-secret.json has an invalid edge public key")?;
    let edge_hex = edge_pub.to_string();
    if let Some(expected) = expected_edge
        && *expected != edge_pub
    {
        bail!(
            "edge-secret.json edge key {}… does not match expected edge {}…",
            &edge_hex[..8],
            &expected.to_string()[..8]
        );
    }
    let sig = parse_signature(&envelope.signature).context("edge-secret.json signature is malformed")?;
    let signed_bytes = format!("{EDGE_SECRET_PREFIX}{}", envelope.payload);
    edge_pub
        .verify(signed_bytes.as_bytes(), &sig)
        .context("edge-secret.json signature verification failed")?;

    let inner: EdgeSecretPayload = serde_json::from_str(&envelope.payload).context("invalid edge-secret payload")?;
    if inner.version != 1 || !inner.edge.eq_ignore_ascii_case(&edge_hex) {
        bail!("edge-secret payload does not match its outer envelope");
    }
    let expected_check = encryption::cipher::check(&owner_key);
    let expected_signer = encryption::cipher::signer(&owner_key).public().to_string();
    if !inner.check.eq_ignore_ascii_case(&expected_check) || !inner.signer.eq_ignore_ascii_case(&expected_signer) {
        bail!("That recovery key does not match the network key that wrapped edge-secret.json.");
    }
    let sealed_bytes = data_encoding::BASE64.decode(inner.sealed.as_bytes()).context("invalid base64 in edge-secret.json")?;
    let about = format!("{EDGE_SECRET_PREFIX}{edge_hex}");
    let secret_bytes = encryption::cipher::open_for_owner(&owner_key, &about, &sealed_bytes)?;
    let secret_str = String::from_utf8(secret_bytes.to_vec()).context("unwrapped EDGE_SECRET is not UTF-8")?;
    let derived_edge = encryption::cipher::edge_public_key_from_secret(&secret_str);
    if derived_edge != edge_pub {
        bail!("Unwrapped EDGE_SECRET does not derive the signed edge public key.");
    }
    let hash_hex = data_encoding::HEXLOWER.encode(&Sha256::digest(secret_str.as_bytes()));
    let hash_prefix = hash_hex[..16].to_owned();
    if !inner.sha256.eq_ignore_ascii_case(&hash_prefix) {
        bail!("Unwrapped EDGE_SECRET hash did not match backup digest.");
    }
    Ok((secret_str, edge_hex, hash_prefix))
}

fn write_secret_file(path: &Path, contents: &str) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        file.write_all(contents.as_bytes())?;
    }
    #[cfg(not(unix))]
    {
        fs::write(path, contents)?;
    }
    Ok(())
}

/// `one restore`, with the words after it.
pub async fn restore(args: &[String]) -> Result<String> {
    let mut flags = std::collections::HashMap::new();
    let mut words = args.iter();
    while let Some(word) = words.next() {
        match word.as_str() {
            "--list" => flags.insert("list", String::new()),
            flag @ ("--from" | "--to" | "--backup" | "--from-keys" | "--to-keys" | "--d1" | "--edge-key" | "--recovery-key-from" | "--edge-secret-out") => {
                flags.insert(&flag[2..], words.next().ok_or_else(|| usage_error(USAGE))?.clone())
            }
            _ => return Err(usage_error(USAGE)),
        };
    }
    let from = Destination::at(flags.get("from").ok_or_else(|| usage_error(USAGE))?, flags.get("from-keys"))?;
    let backups = from.list("backups/").await?;
    if flags.contains_key("list") {
        return Ok(backups.iter().map(|name| name.trim_start_matches("backups/")).collect::<Vec<_>>().join("\n"));
    }
    if !flags.contains_key("to") && !flags.contains_key("d1") && !flags.contains_key("edge-secret-out") {
        return Err(usage_error(USAGE));
    }

    let name = match flags.get("backup") {
        Some(name) => format!("backups/{name}"),
        None => backups.last().cloned().context("There's no backup there.")?,
    };
    let backup = name.trim_start_matches("backups/");
    let listed = from.get(&name).await?.with_context(|| format!("There's no backup {backup} there."))?;
    let listed: Listed = serde_json::from_slice(&listed).context("that backup's list of blobs isn't one")?;

    // Verify the sign-in D1 snapshot BEFORE writing anything to --to or --d1 so a forged snapshot fails cleanly.
    let verified_d1 = if flags.contains_key("d1") || flags.contains_key("edge-key") || (flags.contains_key("recovery-key-from") && !flags.contains_key("edge-secret-out")) {
        Some(verify_and_render_d1(&from, &listed.blobs, flags.get("edge-key"), flags.get("recovery-key-from")).await?)
    } else {
        None
    };

    let unwrapped_secret = if let Some(out) = flags.get("edge-secret-out") {
        let rec = flags
            .get("recovery-key-from")
            .ok_or_else(|| usage_error("--edge-secret-out requires --recovery-key-from <file>"))?;
        let expected_edge = match &verified_d1 {
            Some((edge_hex, _, _)) => Some(edge_hex.parse::<PublicKey>()?),
            None => match flags.get("edge-key") {
                Some(k) => Some(k.trim().to_ascii_lowercase().parse::<PublicKey>().context("--edge-key is not a 64-hex Ed25519 public key")?),
                None => None,
            },
        };
        let (sec, edge_hex, hash_prefix) = verify_and_unwrap_edge_secret(&from, &listed.blobs, expected_edge.as_ref(), rec).await?;
        Some((out.clone(), sec, edge_hex, hash_prefix))
    } else {
        None
    };

    let mut summary = Vec::new();
    if let Some(to_flag) = flags.get("to") {
        let to = Destination::at(to_flag, flags.get("to-keys"))?;
        // The network's list of servers isn't restored: the first server started on the bucket is its server then, as
        // a new network's first is, since the ones it had may be gone with the bucket.
        let blobs: Vec<Blob> = listed.blobs.into_iter().filter(|blob| blob.key != "network/servers").collect();
        // A network is restored into an empty bucket, or into one that a restore of this backup was cut short in, which
        // holds only blobs it has: it carries on from there, as a bucket writes each blob whole or not at all.
        let there: std::collections::HashSet<String> = to.list("").await?.into_iter().collect();
        let keys: std::collections::HashSet<&str> = blobs.iter().map(|blob| blob.key.as_str()).collect();
        if let Some(other) = there.iter().find(|key| !keys.contains(key.as_str())) {
            bail!(
                "{to_flag} holds {other}, which backup {backup} doesn't. A network is restored into an empty bucket, or into one a \
                 restore of the same backup was cut short in."
            )
        }
        let blobs: Vec<Blob> = blobs.into_iter().filter(|blob| !there.contains(&blob.key)).collect();
        let began = Instant::now();
        for some in blobs.chunks(AT_ONCE) {
            try_join_all(some.iter().map(|blob| async {
                let data = fetch_blob(&from, blob).await?;
                to.put(&blob.key, data).await
            }))
            .await?;
        }
        let bytes = blobs.iter().map(|blob| blob.size).sum();
        summary.push(format!(
            "Restored backup {backup}: {} blobs, {}, in {} ms{}. The first server started on it acts for the network, and \
             its other servers are added again.",
            blobs.len(),
            size(bytes),
            began.elapsed().as_millis(),
            if there.is_empty() { String::new() } else { format!(", carrying on from the {} it had restored", there.len()) }
        ));
    }

    if let Some((edge_hex, sql, counts)) = verified_d1 {
        let count_text = counts.iter().map(|(table, n)| format!("{table}: {n}")).collect::<Vec<_>>().join(", ");
        if let Some(out) = flags.get("d1") {
            let path = Path::new(out);
            if let Some(parent) = path.parent().filter(|parent| !parent.as_os_str().is_empty()) {
                fs::create_dir_all(parent)?;
            }
            fs::write(path, sql).with_context(|| format!("couldn't write {out}"))?;
            summary.push(format!(
                "Verified sign-in D1 snapshot (edge {}…) and wrote SQL to {out} ({count_text}). Apply after D1 migrations with: \
                 wrangler d1 execute network-sign-in --remote --file {out}",
                &edge_hex[..8]
            ));
        } else {
            summary.push(format!("Verified sign-in D1 snapshot (edge {}…, {count_text}).", &edge_hex[..8]));
        }
    }

    if let Some((out, sec, edge_hex, hash_prefix)) = unwrapped_secret {
        write_secret_file(Path::new(&out), &format!("EDGE_SECRET={sec}\n"))
            .with_context(|| format!("couldn't write {out}"))?;
        summary.push(format!(
            "Verified and unwrapped EDGE_SECRET (edge {}…, sha256 {}…) to {out} (mode 0600). Apply to network-sign-in Worker with `wrangler secret put EDGE_SECRET` or `apps/sign-in/edge/secrets`.",
            &edge_hex[..8],
            hash_prefix
        ));
    }

    Ok(summary.join("\n"))
}
