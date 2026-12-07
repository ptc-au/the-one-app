//! What a client keeps: every answer a server gave to something that only reads, as a file in the client's home.
//! A view (an app, or the home screen) is shown what was kept at once and asked again behind it, so it opens as
//! fast with no server up as with one. An answer is kept as whoever asked it: the device's person, or who the
//! client says it acts as or for, so nobody is shown what was answered someone else.
//!
//! Something large isn't in an answer: the answer has a short-lived link to it in the bucket. The client fetches it
//! while the link lasts and keeps it, and sends what's large the same way, by a link a server hands it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use std::fs;
use std::io::{Read, Write};

use anyhow::{Context, Result, bail};
use futures_util::future::join_all;
use futures_util::stream::{self, StreamExt, TryStreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::Client;

impl Client {
    /// Asks the server for `method`, which only reads, and keeps its answer. A list of files is answered once it's
    /// whole (`keep_whole`). Where what's kept says its ETag (`_meta.etag`), it's asked with it (`ifNoneMatch`, as
    /// HTTP's `If-None-Match`), and a server that answers it isn't modified is answered with what's kept: a `one`
    /// command asked for the whole of PTC's tools each time it ran, 780 KB, a second over a relay. Asked in the
    /// `background` (`rpc::background`) where nobody asks it right then, as what a server said changed, which neither
    /// wakes the network's sleeping Cloudflare server nor keeps it awake.
    pub async fn fresh(&self, method: &str, params: &Value, background: bool) -> Result<Value> {
        let kept = self.cached(method, params);
        let mut asked = params.clone();
        if let Some(etag) = kept.as_ref().and_then(|kept| kept["_meta"]["etag"].as_str()) {
            asked["_meta"]["ifNoneMatch"] = json!(etag);
        }
        if background {
            asked["_meta"]["background"] = json!(true);
        }
        let response = self.request(method, asked).await?;
        if let Some(kept) = kept.filter(|_| response["_meta"]["notModified"] == true) {
            return Ok(kept);
        }
        if method == "resources/list" {
            return Ok(self.keep_whole(params, response).await);
        }
        self.keep(method, params, &response)?;
        Ok(response)
    }

    /// A list of files a server gave, as a page loads its files from it: each version's files (`ui://<app>/<code>/…`,
    /// which never change) are kept first, so a page and everything it loads are one version's, all here, as a CDN's
    /// hashed assets are, whatever the server keeps after. A server keeps only the last few versions' files, and one
    /// still moving to the latest may list a version whose files are gone: a list whose files couldn't all be kept
    /// isn't taken, and the one kept before it is answered, whose files all are, while Telemetry hears why. With none
    /// kept yet, as on a first start, it's answered at once and kept once it's whole, as its files are fetched anyway.
    /// It's boxed, as asking a server may ask for its list of tools again (`fresh`), which this is in.
    fn keep_whole(&self, params: &Value, listed: Value) -> futures_util::future::BoxFuture<'static, Value> {
        let Some(client) = self.me.upgrade() else { return Box::pin(async { listed }) };
        let kept = client.cached("resources/list", params);
        let runtime = self.runtime.clone();
        let keeping = {
            let (params, listed) = (params.clone(), listed.clone());
            async move {
                let files = listed["resources"].as_array().into_iter().flatten().filter_map(|resource| resource["uri"].as_str());
                // Each read as a page asks it, for whoever the list is for (`_meta.subject`), so it's what it finds.
                let reads = files.filter(|uri| uri.starts_with("ui://")).map(|uri| {
                    let mut read = params.clone();
                    read["uri"] = json!(uri);
                    read
                });
                let missing: Vec<Value> = reads.filter(|read| !client.cache_file("resources/read", read).exists()).collect();
                // What's in each file, by its SHA-256, where the server says: one kept from a version before is kept
                // for this one from that, not read again, as a CDN's content-addressed assets are.
                let hashes: HashMap<String, String> = listed["resources"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|resource| Some((resource["uri"].as_str()?.to_owned(), resource["_meta"]["sha256"].as_str()?.to_owned())))
                    .filter(|(_, hash)| hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
                    .collect();
                let fetch = |read: Value| {
                    let client = client.clone();
                    let hash = read["uri"].as_str().and_then(|uri| hashes.get(uri)).cloned();
                    async move {
                        let uri = read["uri"].clone();
                        let kept = hash.as_deref().and_then(|hash| used(&client.home.join("cache").join("sha256").join(hash)));
                        if let Some(content) = kept.and_then(|kept| serde_json::from_slice::<Value>(&kept).ok()) {
                            let mut content = content;
                            content["uri"] = uri;
                            return client.keep("resources/read", &read, &json!({"contents": [content]}));
                        }
                        let response = client.request("resources/read", read.clone()).await?;
                        if let Some(hash) = &hash {
                            let mut content = response["contents"][0].clone();
                            if let Some(content) = content.as_object_mut() {
                                content.remove("uri");
                            }
                            keep_file(&client.home.join("cache").join("sha256").join(hash), content.to_string().as_bytes())?;
                        }
                        client.keep("resources/read", &read, &response)
                    }
                };
                let whole = stream::iter(missing).map(fetch).buffer_unordered(8).try_collect::<Vec<_>>().await;
                let whole = whole.and_then(|_| client.keep("resources/list", &params, &listed));
                if let Err(error) = &whole {
                    client.report(json!({"name": "one.client.cache", "error": format!("{error:#}")}));
                }
                whole.is_ok()
            }
        };
        Box::pin(async move {
            match kept {
                Some(kept) => if keeping.await { listed } else { kept },
                None => {
                    runtime.spawn(keeping);
                    listed
                }
            }
        })
    }

    /// Keeps `answer` as what `method` was last answered with. A tool's error isn't kept, as HTTP's `stale-if-error`
    /// has it: it says why it failed then, so a view opened later shows what was answered before it, and asks again,
    /// where it showed a day-old "couldn't be reached" as if it were now.
    /// An answer that says no device may keep it (`unkept`) isn't, and what was kept of it before goes.
    pub fn keep(&self, method: &str, params: &Value, response: &Value) -> Result<()> {
        if response["isError"] == true {
            return Ok(());
        }
        let file = self.cache_file(method, params);
        if unkept(response) {
            return match fs::remove_file(&file) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
                _ => Ok(()),
            };
        }
        keep_file(&file, response.to_string().as_bytes())
    }

    /// What a server last answered `method` with.
    pub fn cached(&self, method: &str, params: &Value) -> Option<Value> {
        serde_json::from_slice(&used(&self.cache_file(method, params))?).ok()
    }

    /// Checks whether a cached response file exists on disk without reading or parsing it.
    pub fn has_cached(&self, method: &str, params: &Value) -> bool {
        self.cache_file(method, params).exists()
    }

    fn cache_file(&self, method: &str, params: &Value) -> PathBuf {
        let key = json!([self.link().who, self.says, method, params]);
        self.home.join("cache").join(crate::hex(&Sha256::digest(key.to_string())))
    }

    /// Fetches each large file a tool answered with, by its link, and keeps it, unless it's kept already: a blob
    /// answered by link is never replaced. The answer then says where the client keeps the file, in the link's
    /// place: `/.file/<name>/<type>`, which is what a view asks this client for it by (`file`). The name is one
    /// that only what was given this answer knows.
    pub(crate) async fn keep_files(&self, result: &mut Value) -> Result<()> {
        let Some(parts) = result.get_mut("content").and_then(Value::as_array_mut) else { return Ok(()) };
        for part in parts.iter_mut().filter(|part| part["type"] == "resource_link") {
            let (Some(link), Some(blob)) = (part["uri"].as_str(), part["name"].as_str()) else { continue };
            let secret = self.key.to_bytes();
            let name = crate::hex(&Sha256::digest([secret.as_slice(), blob.as_bytes()].concat()));
            let file = self.home.join("files").join(&name);
            if !file.exists() {
                let web = crate::web()?;
                let fetched = async { web.get(link).send().await?.error_for_status()?.bytes().await };
                write(&file, &fetched.await.context("The file couldn't be fetched. Check this device is online.")?)?;
            }
            let kind = part["mimeType"].as_str().unwrap_or("application/octet-stream");
            part["uri"] = format!("/.file/{name}/{kind}").into();
        }
        Ok(())
    }

    /// A large file this client keeps, by what follows `/.file/` in where an answer said it is: what kind of file
    /// it is, and the file.
    pub fn file(&self, path: &str) -> Option<(String, Vec<u8>)> {
        let (name, kind) = path.split_once('/')?;
        let named = !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_hexdigit());
        Some((kind.to_owned(), fs::read(self.home.join("files").join(name).as_path()).ok().filter(|_| named)?))
    }

    /// Sends a file that's too large to go in a call to where the network keeps it, for a tool of `app`: a
    /// server gives a short-lived link to send it by. Gives the name that tool takes for it. A send the store
    /// answers with a server error, or that never reaches it, is tried again with the same link, which lasts a
    /// minute, as AWS's SDKs try S3's (R2 answered 500 once on 25 Nov, and a network's installers weren't
    /// published); one that landed though its answer didn't is taken as sent, which the store says by refusing
    /// another (412, as it's only sent where nothing is yet).
    pub async fn upload(&self, app: &str, file: Vec<u8>) -> Result<String> {
        let response = self.request("tools/call", json!({"name": "upload", "arguments": {"app": app}})).await?;
        let text = response["content"][0]["text"].as_str().unwrap_or_default();
        if response["isError"] == true {
            bail!("{text}")
        }
        let to: Value = serde_json::from_str(text).context("the server didn't say where to send the file")?;
        let (Some(method), Some(url), Some(name)) = (to["method"].as_str(), to["url"].as_str(), to["upload"].as_str())
        else {
            bail!("the server didn't say where to send the file")
        };
        let (web, method) = (crate::web()?, reqwest::Method::from_bytes(method.as_bytes())?);
        let mut waits = [2, 4, 8].into_iter();
        let mut again = false;
        loop {
            let mut send = web.request(method.clone(), url).body(file.clone());
            for (header, value) in to["headers"].as_object().into_iter().flatten() {
                send = send.header(header, value.as_str().unwrap_or_default());
            }
            let sent = send.send().await;
            if let Some(wait) = waits.next().filter(|_| sent.as_ref().map_or(true, |sent| sent.status().is_server_error())) {
                tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
                again = true;
                continue;
            }
            if !(again && sent.as_ref().is_ok_and(|sent| sent.status() == reqwest::StatusCode::PRECONDITION_FAILED)) {
                sent.and_then(reqwest::Response::error_for_status)
                    .context("The file couldn't be sent. Check this device is online, then try again.")?;
            }
            return Ok(name.to_owned());
        }
    }
}

/// What a file of the cache holds, and it's used now: its modified time says so, which is what `evict` goes by, as a
/// disk cache that evicts the least recently used goes by when each entry was last used (a file's access time isn't
/// kept by every system, or is only kept once a day). It's marked once an `EVICTS`, all `evict` tells apart, not at
/// each read: Windows' antivirus scans a file again at its next open once it's been opened to write, which each read
/// did, and an app's files opening after a start took 300-400 ms each.
fn used(file: &Path) -> Option<Vec<u8>> {
    let mut kept = fs::File::open(file).ok()?;
    let mut bytes = Vec::new();
    kept.read_to_end(&mut bytes).ok()?;
    let marked = kept.metadata().and_then(|m| m.modified()).ok().and_then(|at| at.elapsed().ok());
    if marked.is_none_or(|since| since > EVICTS) {
        // Whether it's marked used doesn't change what it holds: another process may have it open, or have replaced it.
        drop(fs::File::options().write(true).open(file).and_then(|kept| kept.set_modified(SystemTime::now())));
    }
    Some(bytes)
}

/// How much the cache keeps of what servers answered (`evict`): as a browser's disk cache or nginx's `max_size`, a
/// size, not a count or an age, since what an answer weighs is what a device has to give.
const CACHE_LIMIT: u64 = 256 << 20;

/// How often the cache is brought under its limit (`evicting`).
const EVICTS: Duration = Duration::from_secs(3600);

/// Removes the least recently used files of the cache (`used`) while it holds more than `CACHE_LIMIT`, down to nine
/// tenths of it, so what's kept isn't evicted again by the next answer.
fn evict(cache: &Path) -> Result<()> {
    // A file being written is named with a dot first (`write`), and left alone.
    let walk = ignore::WalkBuilder::new(cache).standard_filters(false).hidden(true).build();
    let mut kept = Vec::new();
    for entry in walk {
        let Ok(entry) = entry else { continue };
        // What's gone since the walk began, or is being replaced, isn't there to count.
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_file() {
            kept.push((meta.modified()?, meta.len(), entry.into_path()));
        }
    }
    let mut total: u64 = kept.iter().map(|(_, size, _)| size).sum();
    if total <= CACHE_LIMIT {
        return Ok(());
    }
    kept.sort();
    for (_, size, file) in kept {
        if total <= CACHE_LIMIT / 10 * 9 {
            break;
        }
        match fs::remove_file(&file) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => total = total.saturating_sub(size),
        }
    }
    Ok(())
}

/// Brings the client's cache under its limit as it's opened and then every `EVICTS`, for as long as the client lives
/// (a command that ends first leaves it to the next one, or the app).
pub(crate) async fn evicting(client: std::sync::Weak<Client>) {
    // Not as a command is run: the first look at the files is after what the client was opened to do.
    tokio::time::sleep(Duration::from_secs(60)).await;
    while let Some(client) = client.upgrade() {
        let cache = client.home.join("cache");
        let evicted = tokio::task::spawn_blocking(move || evict(&cache)).await;
        if let Err(error) = evicted.map_err(anyhow::Error::from).and_then(|evicted| evicted) {
            client.report(json!({"name": "one.client.cache", "error": format!("{error:#}")}));
        }
        drop(client);
        tokio::time::sleep(EVICTS).await;
    }
}

/// Whether an answer says no device may keep it, as HTTP's `Cache-Control: no-store`: what an encrypted item holds
/// (an app's tool that says `no_store`).
fn unkept(response: &Value) -> bool {
    response["_meta"]["noStore"] == true
}

/// Writes a file whole, under a name no other write has, then gives it its name: another ask, or another program
/// of this client, may be reading it or keeping the same thing. What's written is on the disk before it has its
/// name, and the name is on the disk after (`sync_folder`): without that, a system that dies between them (a phone
/// that's out of memory, a laptop that loses power) can leave the name on a file with nothing in it, as ext4 and f2fs
/// do.
pub(crate) fn write(file: &Path, bytes: &[u8]) -> Result<()> {
    named(file, bytes, true)
}

/// Writes a file of the cache whole, as `write`, but leaves it to the system when it's on the disk, as a browser's
/// HTTP cache does: one a system that died left with nothing in it isn't JSON, so it's read as not kept (`cached`)
/// and asked again. A Mac's sync is `F_FULLFSYNC`, which empties the whole disk's cache and holds what else reads or
/// writes it: an app's open wrote some of its answers here and waited 55-120 ms on them (4 Dec).
fn keep_file(file: &Path, bytes: &[u8]) -> Result<()> {
    named(file, bytes, false)
}

fn named(file: &Path, bytes: &[u8], synced: bool) -> Result<()> {
    let folder = file.parent().context("what's kept is kept in a folder")?;
    fs::create_dir_all(folder)?;
    let mut writing = tempfile::NamedTempFile::new_in(folder)?;
    writing.write_all(bytes)?;
    if synced {
        writing.as_file().sync_all()?;
    }
    // Named by std's rename, not tempfile's `persist`: on Windows, MoveFileEx alone is refused (Access is denied)
    // where another ask has the file open to read it, and std's rename then replaces it as POSIX's does.
    let written = writing.into_temp_path().keep()?;
    fs::rename(&written, file).inspect_err(|_| drop(fs::remove_file(&written)))?;
    if synced { sync_folder(folder) } else { Ok(()) }
}

/// Puts the names in `folder` on the disk (fsync of the directory, as POSIX's rename needs for the name to last).
/// Windows keeps a folder's names in its journal and has no call to ask for it.
pub(crate) fn sync_folder(folder: &Path) -> Result<()> {
    #[cfg(unix)]
    fs::File::open(folder)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = folder;
    Ok(())
}

/// One cached read in a `Subscription`, as stale-while-revalidate has it (SWR, TanStack Query, Apollo): the view is
/// always answered `response` at once, and a write, a server saying something changed, or its answer going stale
/// (`STALE_TIME`), asks again behind it (`fetching`), telling the view when the answer comes back different.
struct Query {
    method: String,
    params: Value,
    /// The last answer the view was given.
    response: Value,
    /// How many times it was asked again after a write: an answer asked before the latest isn't shown over it.
    invalidated: u64,
    /// The generation `response` was fetched at.
    fetched: u64,
    /// The refetch a write started, which a refresh joins rather than asking again.
    fetching: Option<(u64, watch::Receiver<bool>)>,
    /// When what a server last answered it with was asked: never, for one shown from what was kept, which is stale.
    answered: Option<Instant>,
    /// How many times the view had been told something changed when it last read it (`Subscription::told`).
    read: u64,
}

/// How long a server's answer is fresh, as TanStack Query's `staleTime`: read again within it, or as its user returns
/// to the view (`refetch_stale`), it isn't asked again. A server says what changes (`notifications/one/changed`), which
/// is asked again whatever this (`invalidate`, `refresh`), so this only bounds what no server said: a view asked the
/// server again for everything it read each time any answer changed or its window came forward, with an answer trusted
/// for 2 s, and Sign In and the Home Screen were asked ~100 times for each time they were opened (27 Nov: 100k
/// `sign-in_people` a week on PTC, the answers the same each time).
const STALE_TIME: Duration = Duration::from_secs(5 * 60);

/// Whether a read's answer is stale: older than `STALE_TIME`, or than it says it's fresh for (`_meta.maxAge`, in
/// seconds, as HTTP's `Cache-Control: max-age`: a widget that shows what only time changes), counted from when it was
/// asked, as HTTP's `Age` is; or it never came from a server.
fn stale(query: &Query) -> bool {
    let max_age = query.response["_meta"]["maxAge"].as_f64().filter(|seconds| seconds.is_finite() && *seconds >= 0.0);
    let fresh = max_age.map_or(STALE_TIME, |seconds| STALE_TIME.min(Duration::from_secs_f64(seconds)));
    query.answered.is_none_or(|at| at.elapsed() >= fresh)
}

/// What one view has been answered since it opened. It asks through this, and every view gets the same, with
/// nothing to write: what only reads is answered at once from what was kept and asked again behind it, as
/// stale-while-revalidate is, so a view opens as fast while its servers restart as with them up; a write resolves as
/// soon as its own answer arrives and has what it may have changed, its app's tools the view was answered, asked again
/// in the background; reads are asked again as a server says something changed, and those that are stale as they're
/// read or the user returns to the view. When an answer comes back different, the view is told to ask again, and is
/// answered at once.
pub struct Subscription {
    client: Arc<Client>,
    /// What only reads, by what was asked, with the answer the view was last given and when it was asked again.
    responses: Mutex<HashMap<String, Query>>,
    /// Tells the view that what it was answered has changed.
    changed: Box<dyn Fn() + Send + Sync>,
    /// How many times the view has been told something changed: a view told reads again what it shows, so what it
    /// didn't read since is no longer shown, and isn't asked again (`refresh`).
    told: AtomicU64,
    /// What it asked with nothing kept, while a server's answer is awaited, by what was asked: the same asked again
    /// meanwhile waits for that answer, as TanStack Query shares a query in flight, where each was asked again (on 25
    /// Nov Settings asked one that took 7 s nine times over as its other answers came in).
    asking: Mutex<HashMap<String, watch::Receiver<Option<Result<Value, String>>>>>,
}

impl Subscription {
    pub fn new(client: Arc<Client>, changed: impl Fn() + Send + Sync + 'static) -> Arc<Self> {
        let view = Arc::new(Self { client, responses: Mutex::default(), changed: Box::new(changed), told: AtomicU64::new(0), asking: Mutex::default() });
        view.client.viewed(&view);
        view
    }

    /// The tools whose answers the view reads, by name, which its client says to its servers (`Client::reading`).
    pub(crate) fn tools(&self) -> Vec<String> {
        let responses = self.responses.lock().expect("no view panics");
        responses.values().filter(|query| query.method == "tools/call").filter_map(|query| query.params["name"].as_str().map(str::to_owned)).collect()
    }

    /// Answers what the view asks: the result of `method`. A write resolves as soon as its own answer arrives.
    pub async fn request(self: &Arc<Self>, method: &str, params: Value) -> Result<Value> {
        if self.reads(method, &params).await {
            return self.read(method, unkeyed(params)).await;
        }
        let response = self.client.request(method, params.clone()).await?;
        // What it may have changed, as its server tells every client: the answers of what
        // an app's tool says it changes, else of its app's, and One Core's own anything, the tools listed too. A tool
        // that failed changed nothing.
        let changed = self.client.changed(&json!({"method": method, "params": params})).await;
        if method == "tools/call" && changed == Changed::Anything {
            self.client.refresh_listed();
        }
        if response["isError"] != true {
            self.invalidate(&changed);
        }
        Ok(response)
    }

    /// Asks again, in the background, for each tool the view was answered that `changed` says a write may have changed
    /// (TanStack Query's `invalidateQueries`). An app's
    /// files aren't asked again for a tool's write: what changes them, an install or a deploy, says so
    /// (`notifications/one/changed`).
    fn invalidate(self: &Arc<Self>, changed: &Changed) {
        let mut spawned = Vec::new();
        {
            let mut responses = self.responses.lock().expect("no view panics");
            for (key, query) in responses.iter_mut().filter(|(_, query)| query.method == "tools/call" && changed.covers(&query.method, &query.params)) {
                query.invalidated += 1;
                let generation = query.invalidated;
                let (tx, rx) = watch::channel(false);
                query.fetching = Some((generation, rx));
                spawned.push((key.clone(), query.method.clone(), query.params.clone(), generation, tx));
            }
        }
        for (key, method, params, generation, tx) in spawned {
            let shown = self.clone();
            tokio::spawn(async move { shown.fetch(key, method, params, generation, Some(tx), true).await });
        }
    }

    /// Asks the server again for what the view still reads that `changed` says may have changed, and tells the view
    /// as each answer changes. What the view hasn't read since it was last told something changed is no longer shown,
    /// as a screen it went on from, and is forgotten rather than asked again: read again, what was kept is shown at
    /// once and asked again behind it. It's asked in the background: nobody asked it right then, and a server said it
    /// changed for a call that kept it awake already (PTC, 5 Dec: a Mac nobody had touched for hours asked its views
    /// again at every change anyone made, which kept PTC's server up).
    pub async fn refresh(&self, changed: &Changed) -> usize {
        self.refetch(|query| changed.covers(&query.method, &query.params), true).await
    }

    /// Asks the server again for what the view still reads that's stale (`STALE_TIME`), as its user returns to it, as
    /// TanStack Query's `refetchOnWindowFocus`: what changed while they were away, a server said (`refresh`).
    pub async fn refetch_stale(&self) {
        self.refetch(stale, false).await;
    }

    /// Asks the server again for what the view still reads that `which` says, and tells the view as each answer
    /// changes, as `refresh` says, in the `background` where nobody asked. → how many it asked for.
    async fn refetch(&self, which: impl Fn(&Query) -> bool, background: bool) -> usize {
        let mut asks = Vec::new();
        let mut waiting = Vec::new();
        let dropped;
        {
            let mut responses = self.responses.lock().expect("no view panics");
            let told = self.told.load(Ordering::Relaxed);
            // What it reads that was forgotten as it raced the view reading it after it was told is shown from what
            // was kept as it's read again, and asked again behind it (`read`): the view isn't told for it, which had
            // every view told, and read everything again, at every change anywhere (3 Dec: ~9,000 a day).
            let before = responses.len();
            responses.retain(|_, query| query.read >= told);
            dropped = before != responses.len();
            for (key, query) in responses.iter() {
                if !which(query) {
                    continue;
                }
                // A write's refetch is already on its way to the server; join it rather than sending a duplicate
                // RPC when `notifications/one/changed` arrives for the same write.
                match &query.fetching {
                    Some((_, rx)) => waiting.push(rx.clone()),
                    None => asks.push((key.clone(), query.method.clone(), query.params.clone(), query.invalidated)),
                }
            }
        }
        let fetches = asks.into_iter().map(|(key, method, params, generation)| async move {
            self.fetch(key, method, params, generation, None, background).await;
        });
        let joins = waiting.into_iter().map(|mut rx| async move {
            let _ = rx.wait_for(|done| *done).await;
        });
        // What it no longer reads, its servers no longer tell it of.
        if dropped {
            self.client.reading();
        }
        let asked = fetches.len() + joins.len();
        tokio::join!(join_all(fetches), join_all(joins));
        asked
    }

    /// Tells the view that what it was answered changed, so it reads again what it shows.
    fn tell(&self) {
        self.told.fetch_add(1, Ordering::Relaxed);
        (self.changed)();
    }

    /// What the view was last answered, at once, or what was kept, asked again behind it; only what was never
    /// answered waits for a server.
    async fn read(self: &Arc<Self>, method: &str, params: Value) -> Result<Value> {
        let key = json!([method, params]).to_string();
        // What a write had asked again is waited for: what was kept from before it would undo what the view just did,
        // as a switch it turned on showing off again until the refetch came back (26 Nov, Virtual Office's door).
        let written = self.responses.lock().expect("no view panics").get(&key).and_then(|query| {
            query.fetching.as_ref().filter(|_| query.fetched < query.invalidated).map(|(_, rx)| rx.clone())
        });
        if let Some(mut written) = written {
            let _ = written.wait_for(|done| *done).await;
        }
        // What the view was answered is shown again at once, and asked again behind it if it's stale (`STALE_TIME`)
        // and isn't being asked: a view outlives its window, and what no server said changed, as a widget's figure, is
        // asked again by its age.
        if let Some(query) = self.responses.lock().expect("no view panics").get_mut(&key) {
            query.read = self.told.load(Ordering::Relaxed);
            if query.fetching.is_none() && stale(query) {
                let (tx, rx) = watch::channel(false);
                query.fetching = Some((query.invalidated, rx));
                let (shown, key, method, params, generation) = (self.clone(), key.clone(), method.to_owned(), params.clone(), query.invalidated);
                tokio::spawn(async move { shown.fetch(key, method, params, generation, Some(tx), false).await });
            }
            return Ok(query.response.clone());
        }
        let asked = Instant::now();
        let (response, revalidate) = match self.client.cached(method, &params) {
            Some(cached) => (cached, true),
            None => (self.first(&key, method, &params).await?, false),
        };
        // What no device may keep isn't kept for the view either: it's asked for each time.
        if unkept(&response) {
            return Ok(response);
        }
        let mut responses = self.responses.lock().expect("no view panics");
        // Another read of the same may have been answered meanwhile, and asked again behind it.
        if let Some(query) = responses.get(&key) {
            return Ok(query.response.clone());
        }
        // What was kept is asked again behind it, which a refetch meanwhile joins.
        let (tx, rx) = watch::channel(false);
        responses.insert(key.clone(), Query {
            method: method.to_owned(),
            params: params.clone(),
            response: response.clone(),
            invalidated: 0,
            fetched: 0,
            fetching: revalidate.then_some((0, rx)),
            answered: (!revalidate).then_some(asked),
            read: self.told.load(Ordering::Relaxed),
        });
        drop(responses);
        // What it reads now, its servers are told, to tell it as it changes.
        self.client.reading();
        if revalidate {
            let shown = self.clone();
            let method = method.to_owned();
            tokio::spawn(async move { shown.fetch(key, method, params, 0, Some(tx), false).await });
        }
        Ok(response)
    }

    /// What a server answers to what had nothing kept, asked once however often it's asked while that's awaited.
    async fn first(&self, key: &str, method: &str, params: &Value) -> Result<Value> {
        let asker = {
            let mut asking = self.asking.lock().expect("no view panics");
            match asking.get(key).filter(|waiting| waiting.has_changed().is_ok()) {
                Some(waiting) => Err(waiting.clone()),
                None => {
                    let (tx, rx) = watch::channel(None);
                    asking.insert(key.to_owned(), rx);
                    Ok(tx)
                }
            }
        };
        match asker {
            Ok(tx) => {
                // Said in the app's log, as a read a window waits on: one a server holds, as it starts, holds the window.
                eprintln!("{} had nothing kept, so it waits for a server", asked(method, params));
                let fresh = self.client.fresh(method, params, false).await;
                self.asking.lock().expect("no view panics").remove(key);
                let _ = tx.send(Some(fresh.as_ref().map(Value::clone).map_err(|error| format!("{error:#}"))));
                fresh
            }
            Err(mut waiting) => {
                let answer = waiting.wait_for(Option::is_some).await.map(|answer| answer.clone().expect("it waited for one"));
                match answer {
                    Ok(answer) => answer.map_err(anyhow::Error::msg),
                    // Whoever asked first stopped waiting before it was answered: this asks itself.
                    Err(_) => self.client.fresh(method, params, false).await,
                }
            }
        }
    }

    async fn fetch(
        &self,
        key: String,
        method: String,
        params: Value,
        generation: u64,
        done: Option<watch::Sender<bool>>,
        background: bool,
    ) {
        let asked = Instant::now();
        let fresh = self.client.fresh(&method, &params, background).await;
        let mut notify = false;
        {
            let mut responses = self.responses.lock().expect("no view panics");
            if let Some(query) = responses.get_mut(&key) {
                if query.fetching.as_ref().is_some_and(|(at, _)| *at == generation) {
                    query.fetching = None;
                }
                // With no server answering, what was kept stays what's shown. Ignore any out-of-order response
                // started before a newer invalidation or fetch.
                if let Ok(fresh) = &fresh
                    && unkept(fresh)
                {
                    // Kept before its tool said not to: the view asks again, and is answered by a server.
                    responses.remove(&key);
                    notify = true;
                } else if let Ok(fresh) = fresh
                    && generation >= query.invalidated
                    && generation >= query.fetched
                {
                    query.fetched = generation;
                    query.answered = Some(asked);
                    if query.response != fresh {
                        query.response = fresh;
                        notify = true;
                    }
                }
            }
        }
        if let Some(tx) = done {
            let _ = tx.send(true);
        }
        if notify {
            self.tell();
        }
    }

    /// Whether asking `method` only reads. A tool does when the server's list of tools says so.
    async fn reads(&self, method: &str, params: &Value) -> bool {
        match method {
            method if crate::resolve::READS.contains(&method) => true,
            "tools/call" => match self.client.reads(&json!({"method": method, "params": params})).await {
                Ok(reads) => reads,
                // Asked as a write, which waits for a server, as the app's log says.
                Err(error) => {
                    eprintln!("{} is asked as a write, since this client can't say whether it only reads: {error:#}", asked(method, params));
                    false
                }
            },
            _ => false,
        }
    }
}

/// A read's params without its idempotency key (`_meta.idempotencyKey`), which only a write uses, as IETF's
/// `Idempotency-Key` is only for what isn't idempotent: a page says one on every call, and with it in what a read is
/// kept by, no read was ever answered from what was kept or joined one in flight, and each was kept again in a file of
/// its own (3 Dec: 45,000 files on the owner's Mac, an answer kept up to six times in an hour).
fn unkeyed(mut params: Value) -> Value {
    if let Some(meta) = params.get_mut("_meta").and_then(Value::as_object_mut) {
        meta.remove("idempotencyKey");
    }
    params
}

/// What was asked, as the app's log says it: `tools/call settings_badge`, `resources/list`.
impl Drop for Subscription {
    fn drop(&mut self) {
        self.client.reading();
    }
}

fn asked(method: &str, params: &Value) -> String {
    params["name"].as_str().map_or_else(|| method.to_owned(), |tool| format!("{method} {tool}"))
}

/// What a server says changed (`notifications/one/changed`): the answers of the tools it names (`tools`), as what an
/// app's tool says it changes, or only some of One Core's own, as a server's build or status; what one app's call did, its
/// tools' answers (`app`); or with neither, anything, as an install or a deploy changes what's listed and what every
/// app answers.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Changed {
    Anything,
    App(String),
    Tools(Vec<String>),
}

impl Changed {
    /// What a server's notice says changed, by its params.
    pub fn of(params: &Value) -> Self {
        match (params["tools"].as_array(), params["app"].as_str()) {
            (Some(tools), _) => Self::Tools(tools.iter().filter_map(Value::as_str).map(str::to_owned).collect()),
            (None, Some(app)) => Self::App(app.to_owned()),
            (None, None) => Self::Anything,
        }
    }

    /// Whether what was asked, `method` with `params`, may be answered differently now.
    pub fn covers(&self, method: &str, params: &Value) -> bool {
        let tool = (method == "tools/call").then(|| params["name"].as_str()).flatten();
        match self {
            Self::Anything => true,
            Self::App(app) => tool.and_then(|tool| tool.strip_prefix(app.as_str())).is_some_and(|rest| rest.starts_with('_')),
            Self::Tools(tools) => tool.is_some_and(|tool| tools.iter().any(|one| one == tool)),
        }
    }
}
