//! Per-run link state, device-tool verification (`answer_request`), and edge metadata helpers.

use std::fs;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::FutureExt;
use iroh::SecretKey;
use serde_json::{Value, json};

use crate::{
    Client, DeviceTools, Subscription, auth,
    auth::Network,
    hex, signed,
    state::Connection,
    status::{Status, code},
};

/// Default timeout for short edge metadata requests.
pub const CONNECT: Duration = Duration::from_secs(3);

/// Per-run identity and network token. Each client process gets an ephemeral key attested by the device key so
/// multiple processes on the same device can open independent `/relay/link` WebSockets.
#[derive(Clone)]
pub(crate) struct Link {
    /// Ephemeral key for this run, used to sign `/relay/link`.
    pub(crate) key: SecretKey,
    /// Network token carrying the run's attestation and whether this run exposes device tools.
    pub(crate) shown: Option<Network>,
    pub(crate) network: Option<Network>,
    pub(crate) who: Option<String>,
    /// The network's edge Ed25519 public signing key (hex), received on `one/token` or `/sign-in/mine`.
    pub(crate) edge: Option<String>,
}

impl Link {
    pub(crate) fn run(device: &SecretKey, network: Option<Network>, who: Option<String>, edge: Option<String>, tools: bool) -> Self {
        let key = SecretKey::generate();
        let attestation = hex(&device.sign(format!("one/run/1\n{}", key.public()).as_bytes()).to_bytes());
        let shown = network.as_ref().map(|network| network.shown(device, &attestation, tools));
        Self { key, shown, network, who, edge }
    }

    /// Whether the token this run shows has ended, as it says: the edge refuses one that has.
    pub(crate) fn ended(&self) -> bool {
        self.network.as_ref().is_some_and(|network| crate::auth::token_ends(Some(&network.token)) <= std::time::SystemTime::now())
    }
}

/// Cache TTL for `/sign-in/mine` (the user's devices and grants), and retry backoff on unknown signer or error.
const THEIRS: Duration = Duration::from_secs(60);
const THEIRS_AGAIN: Duration = Duration::from_secs(10);

/// Deduplication window for repeated device-tool calls carrying the same claim.
const DONE: Duration = Duration::from_secs(120);

/// Checks that `signature` (hex) is `by`'s (hex) Ed25519 signature over `message`.
pub(crate) fn verified(by: &str, message: &str, signature: &str) -> bool {
    let (Ok(by), Some(signature)) = (
        by.parse::<iroh::PublicKey>(),
        data_encoding::HEXLOWER.decode(signature.as_bytes()).ok().and_then(|bytes| <[u8; 64]>::try_from(bytes).ok()),
    ) else {
        return false;
    };
    by.verify(message.as_bytes(), &iroh::Signature::from_bytes(&signature)).is_ok()
}

impl Client {
    pub(crate) fn link(&self) -> Link {
        self.link.read().expect("no renewal panics").clone()
    }

    /// Tracks whether this client is actively watching (for foreground reconnect probes).
    pub async fn watch(&self, watching: bool) {
        self.watching.store(watching, Ordering::Relaxed);
    }

    pub(crate) fn reading(&self) {
        let views: Vec<_> = {
            let mut views = self.views.lock().expect("no view panics");
            views.retain(|view| view.strong_count() > 0);
            views.iter().filter_map(std::sync::Weak::upgrade).collect()
        };
        let reads = views.iter().flat_map(|view| view.tools()).collect();
        let mut watched = self.watched.lock().expect("no view panics");
        if let Some((round, _)) = watched.reading(reads) {
            watched.answered(round);
        }
    }

    pub(crate) fn viewed(&self, view: &Arc<Subscription>) {
        self.views.lock().expect("no view panics").push(Arc::downgrade(view));
    }

    /// Executes a `tools/call` for a local `DeviceTools` provider received over `/relay/link`, after verifying the
    /// caller's signature or grant (`vouched`).
    pub(crate) async fn answer_request(&self, request: Value) -> Value {
        self.answer_request_with(request, None).await
    }

    /// Executes a `tools/call` for a local `DeviceTools` provider, optionally using an already-verified `Theirs`
    /// built from the edge-signed member list so direct peer calls never hit `/sign-in/mine`.
    pub(crate) async fn answer_request_with(&self, request: Value, verified_theirs: Option<signed::Theirs>) -> Value {
        let error = |code: i64, message: String| json!({"jsonrpc": "2.0", "id": request["id"], "error": {"code": code, "message": message}});
        let name = request["params"]["name"].as_str().unwrap_or_default();
        let meta = &request["params"]["_meta"];
        let found = self.tools.iter().find_map(|tools| Some((tools, tools.tool(name, meta)?)));
        let Some((tools, tool)) = found.filter(|_| request["method"] == "tools/call") else {
            return error(-32601, format!("This device has no {} {name}", request["method"].as_str().unwrap_or("method")));
        };
        let arguments = request["params"]["arguments"].clone();
        let refuse = |refused: signed::Refused| {
            let refused = Status::new(code::PERMISSION_DENIED, "NOT_ASKED_BY_ITS_PERSON", format!("This device didn't do {name}: {}", refused.why()));
            json!({"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32000, "message": refused.message, "data": refused}})
        };
        let (claim, signed) = match self.vouched(tools.as_ref(), tool, name, &arguments, &request["params"]["_meta"]["one/signed"], verified_theirs).await {
            Ok(vouched) => vouched,
            Err(refused) => return refuse(refused),
        };
        let waits = request["params"]["_meta"]["timeout"].as_u64();
        let (tools, tool) = (tools.clone(), tool.to_owned());
        let called = async move {
            let called = tools.call_for(&tool, arguments, signed);
            let called = match waits {
                Some(waits) => tokio::time::timeout(Duration::from_millis(waits), called).await.unwrap_or_else(|_| {
                    Err(anyhow::anyhow!("It wasn't done within the {} ms its caller waits, so it was dropped.", waits))
                }),
                None => called.await,
            };
            match called {
                Ok(result) => result,
                Err(why) => json!({"content": [{"type": "text", "text": format!("{why:#}")}], "isError": true}),
            }
        };
        let result = match claim {
            None => called.await,
            Some(claim) => {
                let doing = {
                    let mut done = self.done.lock().expect("no answer panics");
                    done.retain(|_, (_, at)| at.elapsed() < DONE);
                    match done.get(&claim) {
                        Some((doing, _)) => Some(doing.clone()),
                        None if !self.claim(&claim) => None,
                        None => {
                            let doing = called.boxed().shared();
                            done.insert(claim, (doing.clone(), Instant::now()));
                            Some(doing)
                        }
                    }
                };
                match doing {
                    Some(doing) => doing.await,
                    None => {
                        self.report(json!({"name": "one.client.unvouched", "attributes": {"one.tool": name, "one.why": signed::Refused::Replayed.why()}}));
                        return refuse(signed::Refused::Replayed);
                    }
                }
            }
        };
        json!({"jsonrpc": "2.0", "id": request["id"], "result": result})
    }

    /// Verifies that a device tool call was signed by one of the user's devices or covered by an active grant.
    async fn vouched(
        &self,
        tools: &dyn DeviceTools,
        tool: &str,
        name: &str,
        arguments: &Value,
        signed: &Value,
        verified_theirs: Option<signed::Theirs>,
    ) -> Result<(Option<String>, Option<signed::Call>), signed::Refused> {
        let asked = signed::asked(signed, verified);
        let called = |asked| match asked {
            signed::Asked::Signed { call, .. } => Some(call),
            _ => None,
        };
        if self.link().network.is_none() {
            return Ok((None, called(asked)));
        }
        let (by, allows) = match &asked {
            signed::Asked::Signed { by, call } => (Some(by.as_str()), tools.allows(tool, arguments, call)),
            _ => (None, false),
        };
        let theirs = match verified_theirs {
            Some(theirs) => Some(theirs),
            None => self.theirs(by).await,
        };
        let me = self.key.public().to_string();
        let refused = match signed::decide(auth::now(), &me, theirs.as_ref(), name, arguments, &asked, allows) {
            signed::Verdict::Asked { claim, .. } => return Ok((Some(claim), called(asked))),
            signed::Verdict::Granted(_) | signed::Verdict::About => return Ok((None, None)),
            signed::Verdict::Refused(refused) => refused,
        };
        self.report(json!({"name": "one.client.unvouched", "attributes": {"one.tool": name, "one.why": refused.why()}}));
        Err(refused)
    }

    pub(crate) async fn theirs(&self, by: Option<&str>) -> Option<signed::Theirs> {
        // When `/relay/link` is synced with a live edge-signed member list, reuse it with zero edge calls.
        if let Some(synced) = self.peer.synced_theirs() {
            return Some(synced);
        }
        let network = self.link().network?;
        let mut kept = self.theirs.lock().await;
        let again = kept.as_ref().is_none_or(|(theirs, listed, asked)| {
            asked.elapsed() > THEIRS_AGAIN && (listed.elapsed() > THEIRS || theirs.as_ref().is_none_or(|theirs| by.is_some_and(|by| !theirs.devices.contains(by))))
        });
        if again {
            match network.mine(&self.key).await {
                Ok(theirs) => {
                    if let Some(edge) = theirs.as_ref().and_then(|t| t.edge.clone()) {
                        self.remember_edge_key(edge);
                    }
                    *kept = Some((theirs, Instant::now(), Instant::now()));
                }
                Err(why) => {
                    self.report(json!({"name": "one.client.theirs", "error": format!("{why:#}")}));
                    match &mut *kept {
                        Some((_, _, asked)) => *asked = Instant::now(),
                        None => *kept = Some((None, Instant::now(), Instant::now())),
                    }
                }
            }
        }
        kept.as_ref().and_then(|(theirs, _, _)| theirs.clone())
    }

    /// Returns the known edge Ed25519 signing public key from memory/config, without making a network call.
    pub(crate) fn cached_edge_key(&self) -> Option<String> {
        self.link().edge
    }

    /// Returns the network's edge Ed25519 signing public key, fetching `/sign-in/mine` once if not yet known.
    pub(crate) async fn edge_key(&self) -> Option<String> {
        if let Some(edge) = self.cached_edge_key() {
            return Some(edge);
        }
        let theirs = self.theirs(None).await?;
        theirs.edge
    }

    /// Caches the edge public signing key in memory and persists it to `<home>/network` once learned
    /// from `/sign-in/mine` or `one/token`.
    pub(crate) fn remember_edge_key(&self, edge: String) {
        let mut link = self.link.write().expect("no renewal panics");
        if link.edge.as_deref() != Some(edge.as_str()) {
            link.edge = Some(edge.clone());
            drop(link);
            auth::NetworkConfig::save_edge(&self.home, &edge);
        }
    }

    /// Drops the cached `/sign-in/mine` device and grant list so the next check fetches fresh data.
    pub(crate) async fn clear_theirs(&self) {
        *self.theirs.lock().await = None;
    }

    /// Applies a pushed signed member list and/or revocation notice from `/relay/link`.
    pub(crate) async fn apply_access_push(&self, members: Option<Value>, revoked: Vec<String>) {
        self.clear_theirs().await;
        if let Some(envelope) = members {
            self.peer.apply_members_push(self, &envelope, &revoked).await;
        } else if !revoked.is_empty() {
            self.peer.disconnect_revoked(&revoked).await;
        }
    }

    fn claim(&self, claim: &str) -> bool {
        let folder = self.home.join("signed");
        let _ = fs::create_dir_all(&folder);
        static PRUNED: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
        let mut pruned = PRUNED.lock().expect("no claim panics");
        if pruned.is_none_or(|at| at.elapsed() > Duration::from_secs(60)) {
            *pruned = Some(Instant::now());
            let stale = std::time::SystemTime::now() - Duration::from_millis(2 * signed::FRESH);
            for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
                if entry.metadata().and_then(|meta| meta.modified()).is_ok_and(|at| at < stale) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        let file = folder.join(crate::hex(&<sha2::Sha256 as sha2::Digest>::digest(claim.as_bytes())));
        match fs::OpenOptions::new().write(true).create_new(true).open(&file) {
            Ok(_) => true,
            Err(why) if why.kind() == std::io::ErrorKind::AlreadyExists => false,
            Err(why) => {
                self.report(json!({"name": "one.client.claim", "error": format!("{why:#}")}));
                true
            }
        }
    }

    pub(crate) fn offline(&self) -> bool {
        self.state.borrow().connection() == Connection::Offline
    }

    /// Returns the latest published build map from the edge (`/relay/update`).
    pub async fn latest(&self) -> Result<Option<serde_json::Map<String, Value>>> {
        self.renew_if_ended().await?;
        let Some(network) = self.link().network else { return Ok(None) };
        self.reached(network.latest(&self.key).await.map(Some))
    }

    /// Returns the trusted server/edge keys from `/sign-in/mine` for client-side secret encryption.
    pub async fn network_servers(&self) -> Result<Option<Vec<String>>> {
        let Some(network) = self.link().network else { return Ok(None) };
        let theirs = network.mine(&self.key).await?.context("the network's edge doesn't know this device")?;
        let mut keys = theirs.servers.unwrap_or_default();
        if let Some(edge) = theirs.edge
            && !keys.contains(&edge)
        {
            keys.push(edge);
        }
        Ok(Some(keys))
    }

    /// Returns the authenticated list of this user's own device public keys from `/sign-in/mine`.
    pub async fn network_devices(&self) -> Result<Option<Vec<String>>> {
        let Some(network) = self.link().network else { return Ok(None) };
        let theirs = network.mine(&self.key).await?.context("the network's edge doesn't know this device")?;
        Ok(Some(theirs.devices.into_iter().collect()))
    }

    /// Encrypts `data` to the edge's public X-Wing key from `/sign-in/mine`.
    pub async fn sealed_for_edge(&self, about: &str, data: &[u8]) -> Result<String> {
        let network = self.link().network.context("a network being built has no edge to encrypt to")?;
        let theirs = network.mine(&self.key).await?.context("the network's edge doesn't know this device")?;
        let (Some(edge), Some(x_wing)) = (theirs.edge, theirs.x_wing) else { bail!("the network's edge has no key to encrypt to yet") };
        let edge: iroh::PublicKey = edge.parse().context("the edge's key isn't one")?;
        Ok(data_encoding::BASE64.encode(&crate::sealed::seal(&edge, Some(&x_wing), about, data)?))
    }
}
