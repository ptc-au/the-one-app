//! Moves a network's data from One Core (Elixir) to the runtime, and converts what else One Core kept in Erlang's terms:
//! - `network`: each app's database, for every person, group and the network, rebuilt from One Core's log and
//!   snapshots in the bucket, made the runtime version's (its migrations; each table both have copied column by
//!   column; then the app's map, `tooling/cutover/<app>.sql`, for what moved, which is built into this binary), written as the runtime writes it under
//!   `runtime/`, and read back and compared row for row. One Core's own data is only read, and an artifact's other
//!   blobs stay where they are. Run again, it writes each database again from the start, until the network is
//!   switched (`runtime/switched`). Says, of every table, how many rows it had and has, and exits 1 if anything
//!   failed or was left (an encrypted database, which needs its keys from the edge), but for one the edge holds no key
//!   of, left in One Core's form for its owner's devices, and data with nowhere to go on the runtime, left as it is.
//! - folder link tokens (`bucket/folder.ex:130,169`): `{folder, key, mode, until}` ETF -> URL-safe base64 JSON
//! - runtime-neutral hashes (survey row 3): `version`, `asked`, `etag`, `skills` via RFC 8785 JCS + SHA-256.
//!
//! Usage (the bucket from `BUCKET`, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY`, as `serve`'s):
//!   convert network --work <folder> [--apps a,b] [--runtime <folder> --ui <folder>] [--address <edge>] [--key <server-key>]
//!     [--databases <owner>/own/<app>/,…]: only those, on a network switched already, each to a place still empty
//!   convert token <base64-erlang-token>
//!   convert hash <version|asked|etag|skills> [json-file]
use anyhow::{Context, Result, anyhow, bail};
use base64::{
    Engine as _,
    engine::general_purpose::{URL_SAFE, URL_SAFE_NO_PAD},
};
use eetf::Term;
use runtime::actor::{ActorHost, ActorId};
use runtime::apps;
use runtime::serve::listed;
use runtime::database::bucket::{BucketStore, Codec, S3Bucket};
use runtime::database::format::{
    FolderToken, LogEntry, SQLITE_MAGIC, log_key, parse_numbered_key, skills_fingerprint_hash, snapshot_key,
    tools_etag_hash, version_code_hash, writes_asked_hash,
};
use runtime::database::lease::Seen;
use runtime::database::storage::{apply_entries, migrate};
use runtime::node::Node;
use runtime::serve::encryption::{edge_codec, read_back_encrypted_runtime_db, rebuild_encrypted_elixir_db};
use runtime::serve::platform::Prefixed;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("network") => cmd_network(&args[1..]),
        Some("token") => cmd_token(&args[1..]),
        Some("hash") => cmd_hash(&args[1..]),
        _ => {
            eprintln!(
                "Usage:\n  convert network --work <folder> [--apps a,b]\n  convert token <base64-erlang-token>\n  convert hash <version|asked|etag|skills> [json-file]"
            );
            std::process::exit(2);
        }
    }
}

/// One app of the checkout whose runtime version keeps a database: its migrations, whether it keeps the network's
/// data alone (`own: "network"`), and the artifact whose keys encrypt it (relative to its owner), if encrypted.
struct Kept {
    app: String,
    network: bool,
    migrations: Vec<String>,
    encrypted: Option<String>,
}

/// A database One Core kept, as it is in the bucket: none, its file rebuilt here, or encrypted.
enum Old {
    None,
    Plain(PathBuf),
    Encrypted,
}

/// What one of its databases came to.
#[derive(Default)]
struct Converted {
    lines: Vec<String>,
    failed: bool,
    /// When One Core's next timer of it was due (`database_timers`, in seconds), in milliseconds, which the Actor's alarm takes over.
    alarm: Option<i64>,
    /// Whether it has no rows at all, so nothing need be written.
    empty: bool,
}

fn cmd_network(args: &[String]) -> Result<()> {
    let mut flags = std::collections::HashMap::new();
    for pair in args.chunks(2) {
        let [flag, value] = pair else { bail!("{} takes a value", pair[0]) };
        flags.insert(flag.trim_start_matches("--").to_string(), value.clone());
    }
    let work = PathBuf::from(flags.get("work").context("--work is needed")?);
    let env = |name: &str| std::env::var(name).with_context(|| format!("{name} is needed in the environment"));
    let s3 = Arc::new(S3Bucket::new(&env("BUCKET")?, &env("ACCESS_KEY_ID")?, &env("SECRET_ACCESS_KEY")?)?);
    // Given `--databases`, only those (`<owner>/own/<app>/`) move, each to a place the runtime has nothing in yet.
    let only: Option<BTreeSet<String>> = flags.get("databases").map(|list| list.split(',').map(String::from).collect());
    if only.is_none() && s3.read(&format!("{RUNTIME}switched"))?.is_some() {
        bail!(
            "This network runs on the runtime already ({RUNTIME}switched): converting again would lose what was written since"
        );
    }
    // The apps are built as `serve` builds them: from what the bucket lists as deployed, with the tools beside this binary.
    let tools = apps::Tools::given(
        &std::env::current_exe()?,
        flags.get("runtime").map(Into::into),
        flags.get("ui").map(Into::into),
    );
    let names: Option<Vec<&str>> = flags.get("apps").map(|list| list.split(',').collect());
    let (kept, names) = kept(&s3, &tools, names.as_deref(), &work)?;
    let edge_auth: Option<(String, iroh::SecretKey)> = match (flags.get("address"), flags.get("key")) {
        (Some(address), Some(key_path)) => Some((address.clone(), client::key(Path::new(key_path))?)),
        (None, None) => None,
        _ => bail!("--address and --key must be given together to convert encrypted databases"),
    };
    let rt =
        edge_auth.as_ref().map(|_| tokio::runtime::Builder::new_current_thread().enable_all().build()).transpose()?;

    // Every key of the bucket but the runtime's own, once: a network's few hundred thousand fit in memory.
    let started = std::time::Instant::now();
    let keys: BTreeSet<String> = s3.list("")?.into_iter().filter(|k| !k.starts_with(RUNTIME)).collect();
    eprintln!("listed {} keys in {:?}", keys.len(), started.elapsed());
    let mut owners: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for key in &keys {
        if let Some((owner, app)) = owner_and_app(key) {
            owners.entry(app.to_string()).or_default().insert(owner);
        }
    }

    let databases = work.join("databases");
    let _ = fs::remove_dir_all(&databases);
    fs::create_dir_all(work.join("elixir"))?;
    fs::create_dir_all(work.join("built"))?;
    // Every database is a plain SQLite file here as it's converted, an encrypted one too: none is left once it's done.
    let scratch = Scratch(vec![databases.clone(), work.join("elixir"), work.join("built"), work.join("back.sqlite")]);
    let runtime: Arc<dyn BucketStore> = Arc::new(Prefixed(s3.clone(), RUNTIME.into()));
    let host = ActorHost::new("cutover", &databases, runtime.clone());
    let (mut written, mut failed, mut encrypted, mut sealed, mut handled) = (vec![], 0, vec![], vec![], BTreeSet::new());
    // What has nowhere to go on the runtime, left in One Core's form, where it stays in the bucket for whoever decides.
    let mut left = vec![];
    for app in &kept {
        let map = MAPS.iter().find(|(name, _)| *name == app.app).map(|(_, sql)| sql.to_string());
        for owner in owners.get(&app.app).into_iter().flatten() {
            let prefix = format!("{owner}/own/{}/", app.app);
            if only.as_ref().is_some_and(|only| !only.contains(&prefix)) {
                continue;
            }
            if only.is_some() {
                let place = app.encrypted.as_ref().map_or(prefix.clone(), |rel| format!("{owner}/{rel}/"));
                if !runtime.list(&place)?.is_empty() {
                    bail!("{place} has the runtime's data already, which converting would replace");
                }
            }
            let file = |folder: &str| work.join(folder).join(format!("{}_{}.sqlite", owner.replace('/', "_"), app.app));
            handled.insert(prefix.clone());
            let (old, codec) = if let Some(ref rel) = app.encrypted {
                let enc_artifact = format!("{owner}/{rel}");
                let enc_prefix = format!("{enc_artifact}/");
                handled.insert(enc_prefix.clone());
                let has_db = keys.range(enc_prefix.clone()..).take_while(|k| k.starts_with(&enc_prefix)).any(|k| {
                    let rest = &k[enc_prefix.len()..];
                    rest.starts_with("log/") || rest.starts_with("snapshot/")
                });
                if !has_db {
                    (None, Codec::Plain)
                } else if let Some((ref address, ref secret)) = edge_auth {
                    match rt.as_ref().unwrap().block_on(edge_codec(s3.as_ref(), address, secret, &enc_artifact)) {
                        Ok(Some((codec, _epoch))) => {
                            let rebuilt = file("elixir");
                            match rebuild_encrypted_elixir_db(
                                s3.as_ref(),
                                &enc_prefix,
                                &codec,
                                &rebuilt,
                                decode_erlang_log_entry,
                            ) {
                                Ok(true) => (Some(rebuilt), codec),
                                Ok(false) => (None, codec),
                                Err(e) => {
                                    println!("{enc_prefix}: couldn't rebuild encrypted database: {e:#}");
                                    failed += 1;
                                    continue;
                                }
                            }
                        }
                        // Sealed only to its owner's devices, as a group's Vault whose members never gave the edge
                        // its key: no server can open it, so it's left in One Core's form for them, and not failed.
                        Ok(None) => {
                            println!("{enc_prefix}: left as it is, as the edge holds none of its keys");
                            sealed.push(enc_prefix);
                            continue;
                        }
                        Err(e) => {
                            println!("{enc_prefix}: couldn't get keys from edge: {e}");
                            encrypted.push(enc_prefix);
                            continue;
                        }
                    }
                } else {
                    encrypted.push(enc_prefix);
                    continue;
                }
            } else {
                let old = elixir(&s3, &keys, &prefix, &file("elixir"))?;
                if matches!(old, Old::Encrypted) {
                    encrypted.push(prefix);
                    continue;
                }
                let old = match old {
                    Old::Plain(path) => Some(path),
                    _ => None,
                };
                (old, Codec::Plain)
            };
            // Of an app that keeps the network's data alone, a person's or group's database is theirs alone, as an
            // Actor of the app run for them reads it, and is moved only when named.
            if app.network && owner != "network" && only.is_none() {
                let held = old.as_deref().map(rows_held).transpose()?.unwrap_or_default();
                if held > 0 {
                    println!("{prefix}: left as it is, as the app keeps only the network's data now, and it holds {held} rows");
                    left.push(prefix.clone());
                }
                continue;
            }
            let uses_blobs = map.as_deref().is_some_and(|m| m.contains("blobs"));
            if old.is_none() && (!uses_blobs || app.encrypted.is_some()) {
                continue;
            }
            let blobs = || -> Result<Vec<(String, Vec<u8>)>> {
                let made = format!("{owner}/made/{}/", app.app);
                let theirs = |k: &&String| {
                    (k.starts_with(&prefix)
                        && !k[prefix.len()..].starts_with("log/")
                        && !k[prefix.len()..].starts_with("snapshot/"))
                        || k.starts_with(&made)
                };
                // What an encrypted app made is encrypted with its artifact's keys, all but each artifact's `keys/`
                // (`Encryption.Codec`) and a Vault item's `contents/`, which its client sealed under a key the item's
                // record holds (`Vault.write_contents`): one that doesn't open stops it, rather than leave out what it holds.
                let sealed = |k: &str| {
                    matches!(codec, Codec::Encrypted { .. })
                        && k.starts_with(&made)
                        && !k.contains("/keys/")
                        && !k.contains("/contents/")
                };
                let named = named_by(map.as_deref().unwrap_or_default())?;
                keys.iter()
                    .filter(theirs)
                    .filter(|k| named(k))
                    .map(|k| {
                        let raw = s3.read(k)?.map(|b| b.0).unwrap_or_default();
                        let body = if sealed(k) {
                            codec.open(k, &raw).with_context(|| format!("{k} doesn't open with its keys"))?
                        } else {
                            raw
                        };
                        Ok((k.clone(), body))
                    })
                    .collect()
            };
            let built = file("built");
            let alarm = match build(app, old.as_deref(), map.as_deref(), blobs, &built) {
                Ok(Converted { empty: true, .. }) => continue,
                Ok(Converted { lines, failed: wrong, alarm, .. }) => {
                    println!("{prefix}");
                    lines.iter().for_each(|line| println!("  {line}"));
                    if wrong {
                        failed += 1;
                        continue;
                    }
                    alarm
                }
                Err(e) => {
                    println!("{prefix}: couldn't convert: {e:#}");
                    failed += 1;
                    continue;
                }
            };
            // Written again from the start, so running again replaces what an earlier run wrote.
            let events = format!("events/{owner}/own/{}/", app.app);
            for stale in runtime
                .list(&prefix)?
                .into_iter()
                .chain(runtime.list(&events)?)
                .chain(runtime.list(&format!("alarms/{}/{owner}/", app.app))?)
            {
                runtime.remove(&stale)?;
            }
            let schema: Vec<&str> = app.migrations.iter().map(String::as_str).collect();
            let id = ActorId::new(app.app.clone(), owner.clone());
            match host.call(&id, &codec, &schema, Seen::Any, |tx| {
                tx.copy_from(&built)?;
                if alarm.is_some() {
                    tx.set_alarm(alarm)?;
                }
                Ok(())
            }) {
                Ok(_) => {
                    // Its events log goes too, so the runtime numbers the events that follow from where One Core stopped:
                    // a client's cursor (`ev_<n>`) is then still a place in it, and not one back at the start that, once
                    // the network is back on One Core, has it sent every event since again.
                    if let Some(old) = old.as_deref() {
                        let log = events_log(old)?;
                        if !log.is_empty() {
                            let id = ActorId::new(app.app.clone(), format!("events/{owner}"));
                            let kept = host.call(&id, &codec, &runtime::serve::events::SCHEMA, Seen::Any, |tx| {
                                for row in &log {
                                    tx.exec("insert or replace into events_log (seq, at, name, occurrence) values (?, ?, ?, ?)", row, false)?;
                                }
                                Ok(())
                            });
                            if let Err(e) = kept {
                                println!("{events}: couldn't write it: {e}");
                                failed += 1;
                            }
                        }
                    }
                    written.push((prefix, built, codec));
                }
                Err(e) => {
                    println!("{prefix}: couldn't write it: {e}");
                    failed += 1;
                }
            }
        }
    }
    // Every other database of One Core's, in an app's own artifact or one it made (the Vault's `items`): of an app of
    // this checkout, its data goes nowhere, unless it's encrypted, and of another checkout's, it's only said.
    let elsewhere: BTreeSet<&str> = keys
        .iter()
        .filter_map(|k| k.find("/log/").or_else(|| k.find("/snapshot/")).map(|at| &k[..=at]))
        .filter(|prefix| only.is_none() && !handled.contains(*prefix))
        .collect();
    let mut others = BTreeSet::new();
    let mut archived = 0;
    for prefix in elsewhere {
        let named = format!("{prefix}log/0");
        let Some((_, app)) = owner_and_app(&named) else { continue };
        if !names.iter().any(|n| n == app) {
            others.insert(app.to_string());
        } else if prefix.contains("/made/soft-delete/") {
            // A deleted artifact's database, kept aside whole as Soft Delete restores it by moving it back.
            archived += 1;
        } else if !kept.iter().any(|k| k.app == app) {
            // An app whose runtime version keeps no database: what One Core kept in one is left as it is.
            let held = {
                let _ = elixir(&s3, &keys, prefix, &work.join("elixir/other.sqlite"))?;
                rusqlite::Connection::open(work.join("elixir/other.sqlite")).ok().map(|db| tables(&db, "main"))
            };
            if let Some(Ok(tables)) = held.filter(|t| t.as_ref().is_ok_and(|t| !t.is_empty())) {
                println!("{prefix}: left as it is, as {app} keeps no database now: {tables:?}");
            }
        } else if let Old::Encrypted = elixir(&s3, &keys, prefix, &work.join("elixir/other.sqlite"))? {
            encrypted.push(prefix.to_string());
        } else {
            // An app of this checkout with no database of its own had only One Core's: its timers (a schedule or an
            // alarm does what they did) and its events log, so it's left as it is unless it kept something else.
            let kept = rusqlite::Connection::open(work.join("elixir/other.sqlite")).ok().map(|db| tables(&db, "main"));
            match kept {
                Some(Ok(tables)) if tables.is_empty() => {}
                _ => {
                    println!("{prefix}: left as it is, as nothing maps it to the app's runtime version");
                    left.push(prefix.to_string());
                }
            }
        }
    }
    if archived > 0 {
        println!("{archived} databases of deleted artifacts (Recently Deleted) left as they are, as Soft Delete restores them whole");
    }
    if !others.is_empty() && !flags.contains_key("apps") {
        println!("Apps of another checkout, with databases this one doesn't convert: {others:?}");
    }

    // Git Repos' list of repos, which One Core kept in an artifact of the app's old name, `repos`, and the runtime keeps in its own.
    for key in keys.iter().filter(|k| only.is_none() && k.starts_with("network/own/repos/index/")) {
        let to = key.replacen("network/own/repos/", "network/own/git-repos/", 1);
        let (body, _) = s3.read(key)?.context("a repo's entry was removed as it was read")?;
        s3.write(&to, &body)?;
    }

    // Each lease handed on, so the runtime's first server takes it at once.
    host.stop(false);

    // Read back as the runtime will, from its own log and snapshot, and compared row for row with what was built.
    let mut same = 0;
    for (prefix, built, codec) in &written {
        let back = work.join("back.sqlite");
        read_back_encrypted_runtime_db(runtime.as_ref(), prefix, codec, &back)?;
        if rows(&back)? == rows(built)? {
            same += 1;
        } else {
            println!("{prefix}: what the runtime reads isn't what was built");
            failed += 1;
        }
    }
    println!(
        "{same} databases converted and read back the same, {failed} failed, {} encrypted not converted, in {:?}",
        encrypted.len(),
        started.elapsed()
    );
    encrypted.iter().for_each(|prefix| println!("  encrypted: {prefix}"));
    sealed.iter().for_each(|prefix| println!("  left, the edge holding none of its keys: {prefix}"));
    left.iter().for_each(|prefix| println!("  left, with nowhere to go on the runtime: {prefix}"));
    drop(scratch);
    if failed > 0 || !encrypted.is_empty() {
        std::process::exit(1);
    }
    Ok(())
}

/// Files and folders removed however `convert network` ends, as they hold what databases hold, decrypted.
struct Scratch(Vec<PathBuf>);

impl Drop for Scratch {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_dir_all(path).or_else(|_| fs::remove_file(path));
        }
    }
}

/// Where the runtime keeps its databases in the network's bucket, beside One Core's.
const RUNTIME: &str = "runtime/";

/// What moved between One Core's version of an app and the runtime's, by app (`tooling/cutover/<app>.sql`).
const MAPS: [(&str, &str); 8] = [
    ("backups", include_str!("../../../../tooling/cutover/backups.sql")),
    ("containers", include_str!("../../../../tooling/cutover/containers.sql")),
    ("encryption", include_str!("../../../../tooling/cutover/encryption.sql")),
    ("home-screen", include_str!("../../../../tooling/cutover/home-screen.sql")),
    ("soft-delete", include_str!("../../../../tooling/cutover/soft-delete.sql")),
    ("software-update", include_str!("../../../../tooling/cutover/software-update.sql")),
    ("stats", include_str!("../../../../tooling/cutover/stats.sql")),
    ("vault", include_str!("../../../../tooling/cutover/vault.sql")),
];

/// Whether a blob is one a map reads, by the `name like '...'` patterns it uses: the rest of an artifact (an installer's file,
/// a Vault item's contents) isn't read into the map's `temp.blobs`.
fn named_by(map: &str) -> Result<impl Fn(&str) -> bool> {
    let patterns: Vec<String> = regex::Regex::new(r"(?i)name\s+like\s+'([^']*)'")?
        .captures_iter(map)
        .map(|c| c[1].to_string())
        .collect();
    let db = rusqlite::Connection::open_in_memory()?;
    Ok(move |name: &str| {
        patterns.iter().any(|pattern| {
            db.query_row("select ?1 like ?2", [name, pattern.as_str()], |r| r.get::<_, bool>(0)).unwrap_or(false)
        })
    })
}

/// Whose and which app's an artifact's blob is: `network`, `users/<name>` or `groups/<name>`, then `own/<app>/` or
/// `made/<app>/`.
fn owner_and_app(key: &str) -> Option<(String, &str)> {
    let parts: Vec<&str> = key.splitn(5, '/').collect();
    let (owner, rest) = match parts.first()? {
        &"network" => ("network".to_string(), parts.get(1..)?),
        &"users" | &"groups" => (format!("{}/{}", parts[0], parts.get(1)?), parts.get(2..)?),
        _ => return None,
    };
    match rest {
        [kind, app, _, ..] if *kind == "own" || *kind == "made" => Some((owner, app)),
        _ => None,
    }
}

/// The apps the bucket lists as deployed (among `names`, if given) whose runtime version keeps a database, each built
/// as `serve` builds it and loaded for its manifest.
fn kept(bucket: &S3Bucket, tools: &apps::Tools, names: Option<&[&str]>, work: &Path) -> Result<(Vec<Kept>, Vec<String>)> {
    let wanted = listed::wanted(listed::read(bucket, &mut Default::default())?);
    let listings: Vec<_> = wanted.values().filter(|l| names.is_none_or(|names| names.contains(&l.name.as_str()))).collect();
    let builds = work.join("builds");
    fs::create_dir_all(&builds)?;
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build()?;
    let node = Node::start(1, 1, Default::default());
    // Every app's source is unpacked before any is built: an app imports others' code from beside its own.
    let roots = listings
        .into_iter()
        .map(|l| Ok((l, l.unpack(bucket, work).with_context(|| format!("unpacking {}", l.name))?)))
        .collect::<Result<Vec<_>>>()?;
    let images = listed::images(work);
    let (mut kept, mut served) = (vec![], vec![]);
    for (listing, root) in roots {
        let app = &listing.name;
        let built =
            listing.built(bucket, tools, &root, images.as_deref(), &builds).with_context(|| format!("building {app}"))?;
        let Some(built) = built else { continue };
        served.push(app.clone());
        let described: Value = serde_json::from_str(&rt.block_on(node.load(app, built.files, &built.entry))?)?;
        let migrations: Vec<String> = described["app"]["migrations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m.as_str().map(String::from))
            .collect();
        if !migrations.is_empty() {
            let encrypted = runtime::bindings::DatabaseOf::of(&described["app"]).map_err(anyhow::Error::msg)?.encrypted;
            kept.push(Kept { app: app.clone(), network: described["app"]["own"] == "network", migrations, encrypted });
        }
    }
    Ok((kept, served))
}

/// One Core's database at `prefix`, rebuilt into `file` from its newest snapshot and the log after it.
fn elixir(bucket: &S3Bucket, keys: &BTreeSet<String>, prefix: &str, file: &Path) -> Result<Old> {
    let numbers = |kind: &str| -> Vec<u64> {
        let at = format!("{prefix}{kind}/");
        keys.range(at.clone()..).take_while(|k| k.starts_with(&at)).filter_map(|k| parse_numbered_key(k)).collect()
    };
    let (snapshots, logs) = (numbers("snapshot"), numbers("log"));
    let _ = fs::remove_file(file);
    let from = snapshots.iter().max().copied().unwrap_or(0);
    if from > 0 {
        let (raw, _) = bucket.read(&snapshot_key(prefix, from))?.context("its snapshot was removed as it was read")?;
        if !raw.starts_with(SQLITE_MAGIC) {
            return Ok(Old::Encrypted);
        }
        fs::write(file, &raw)?;
    }
    let mut entries = vec![];
    for number in logs.into_iter().filter(|n| *n > from) {
        let Some((raw, _)) = bucket.read(&log_key(prefix, number))? else { continue };
        match decode_erlang_log_entry(&raw) {
            Ok(entry) => entries.push(entry),
            Err(_) => return Ok(Old::Encrypted),
        }
    }
    if entries.iter().any(|e| e.size.is_some()) {
        apply_entries(&entries, file)?;
    }
    Ok(if file.exists() { Old::Plain(file.to_path_buf()) } else { Old::None })
}

/// The runtime's database for `app`, built into `file`: its migrations, then each table One Core's database has too
/// copied column by column, but those the app's map (`tooling/cutover/<app>.sql`) inserts into itself, then the map.
/// The map runs with One Core's database attached as `old` and, where it names them, the artifact's other blobs in
/// `blobs (name, body)`. Says, of each of One Core's tables, how many rows it had and how many its namesake has now.
fn build(
    app: &Kept,
    old: Option<&Path>,
    map: Option<&str>,
    blobs: impl FnOnce() -> Result<Vec<(String, Vec<u8>)>>,
    file: &Path,
) -> Result<Converted> {
    let _ = fs::remove_file(file);
    let db = rusqlite::Connection::open(file)?;
    let schema: Vec<&str> = app.migrations.iter().map(String::as_str).collect();
    migrate(&db, &schema)?;
    db.execute("attach database ?1 as old", [old.map_or(":memory:".into(), |p| p.to_string_lossy().into_owned())])?;
    let mapped: BTreeSet<String> = regex::Regex::new(r#"(?i)insert\s+(?:or\s+\w+\s+)?into\s+(?:main\.)?"?(\w+)"#)?
        .captures_iter(map.unwrap_or_default())
        .map(|c| c[1].to_string())
        .collect();
    let (new, was) = (tables(&db, "main")?, tables(&db, "old")?);
    for table in new.iter().filter(|t| was.contains(*t) && !mapped.contains(*t)) {
        let columns = |schema: &str| -> Result<BTreeSet<String>> {
            let mut stmt = db.prepare(&format!("select name from pragma_table_info(?1, ?2)"))?;
            Ok(stmt.query_map([table.as_str(), schema], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
        };
        let both: Vec<String> = columns("main")?.intersection(&columns("old")?).map(|c| format!("\"{c}\"")).collect();
        let both = both.join(", ");
        // What a migration put in a table (Agent Board's schemas, say) gives way to what the network had.
        db.execute_batch(&format!(
            "insert or replace into main.\"{table}\" ({both}) select {both} from old.\"{table}\""
        ))
        .with_context(|| format!("copying {table}"))?;
    }
    if let Some(map) = map {
        if map.contains("blobs") {
            db.execute_batch("create temp table blobs (name text primary key, body blob)")?;
            let mut insert = db.prepare("insert into temp.blobs values (?1, ?2)")?;
            for (name, body) in blobs()? {
                insert.execute(rusqlite::params![name, body])?;
            }
        }
        db.execute_batch(map).context("running the map")?;
    }
    let count = |schema: &str, table: &str| -> Result<i64> {
        Ok(db.query_row(&format!("select count(*) from {schema}.\"{table}\""), [], |r| r.get(0))?)
    };
    let mut converted = Converted::default();
    for table in &was {
        let had = count("old", table)?;
        if new.contains(table) {
            let has = count("main", table)?;
            converted.lines.push(format!("{table}: {had} -> {has}"));
            // A table copied as it was has every row, and any its migrations add (a default Agent Board schema); one
            // the map makes may have fewer, as it says why.
            converted.failed |= has < had && !mapped.contains(table);
        } else if had > 0 {
            converted.lines.push(format!("{table}: {had} -> nowhere"));
            // The runtime has nowhere for what One Core owed an outside receiver (`events_*`), which is only history in `events_log`.
            converted.failed |= table.starts_with("events_");
        }
    }
    for table in new.iter().filter(|t| !was.contains(*t)) {
        let has = count("main", table)?;
        if has > 0 {
            converted.lines.push(format!("{table}: made, {has}"));
        }
    }
    let mut total = 0;
    for table in &new {
        total += count("main", table)?;
    }
    converted.empty = total == 0 && old.is_none();
    if tables_named(&db, "old", "database_timers")? {
        converted.alarm = db.query_row("select min(at) * 1000 from old.database_timers", [], |r| r.get(0))?;
    }
    db.execute("detach database old", [])?;
    Ok(converted)
}

/// What One Core's events log holds, each as `[seq, at, name, occurrence]`.
fn events_log(old: &Path) -> Result<Vec<Vec<Value>>> {
    let db = rusqlite::Connection::open_with_flags(old, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !tables_named(&db, "main", "events_log")? {
        return Ok(vec![]);
    }
    let mut read = db.prepare("select seq, at, name, occurrence from events_log order by seq")?;
    let rows = read
        .query_map([], |r| Ok(vec![Value::from(r.get::<_, i64>(0)?), Value::from(r.get::<_, i64>(1)?), Value::from(r.get::<_, String>(2)?), Value::from(r.get::<_, String>(3)?)]))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(rows)
}

fn tables_named(db: &rusqlite::Connection, schema: &str, name: &str) -> Result<bool> {
    Ok(db.query_row(&format!("select count(*) from {schema}.sqlite_schema where type = 'table' and name = ?1"), [name], |r| r.get::<_, i64>(0))? > 0)
}

/// A database's tables, but SQLite's own, and the runtime's alarm and One Core's: its timers become the alarm, a
/// schedule's last run is the runtime's own (`serve/timer.rs`), and the events log the runtime has no use for.
fn tables(db: &rusqlite::Connection, schema: &str) -> Result<BTreeSet<String>> {
    let sql = format!(
        "select name from {schema}.sqlite_schema where type = 'table' and name not like 'sqlite_%' and name not in ('actor_alarm', 'database_alarm', 'database_timers', 'database_scheduled', 'events_log')"
    );
    Ok(db.prepare(&sql)?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
}

/// How many rows a database holds in the tables that are an app's.
fn rows_held(file: &Path) -> Result<i64> {
    let db = rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut held = 0;
    for table in tables(&db, "main")? {
        held += db.query_row(&format!("select count(*) from \"{table}\""), [], |r| r.get::<_, i64>(0))?;
    }
    Ok(held)
}

/// Every table's rows, each as its values, sorted: two databases with the same are the same.
fn rows(file: &Path) -> Result<BTreeMap<String, Vec<String>>> {
    let db = rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut all = BTreeMap::new();
    for table in tables(&db, "main")? {
        let mut stmt = db.prepare(&format!("select * from \"{table}\""))?;
        let width = stmt.column_count();
        let mut rows: Vec<String> = stmt
            .query_map([], |r| {
                (0..width).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<rusqlite::Result<Vec<_>>>()
            })?
            .map(|row| row.map(|values| format!("{values:?}")))
            .collect::<rusqlite::Result<_>>()?;
        rows.sort();
        all.insert(table, rows);
    }
    Ok(all)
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
    let bytes = URL_SAFE.decode(raw_b64).or_else(|_| URL_SAFE_NO_PAD.decode(raw_b64)).context("decode base64 token")?;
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
            let name =
                val["name"].as_str().ok_or_else(|| anyhow!("asked input needs {{\"name\": ..., \"inputs\": ...}}"))?;
            writes_asked_hash(name, &val["inputs"])
        }
        "etag" => tools_etag_hash(&val),
        "skills" => skills_fingerprint_hash(&val),
        other => bail!("unknown hash kind: {other} (expected version|asked|etag|skills)"),
    };
    println!("{hash}");
    Ok(())
}
