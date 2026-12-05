//! Encrypted artifacts and databases: opening an artifact's keys from the network's edge (`/encryption/keys/open`)
//! for one call and letting go of them with the call (`Codec::Encrypted`).
use super::{Principal, Server};
use crate::bindings::edge;
use crate::database::bucket::{BucketStore, Codec, WriteStatus};
use crate::database::format::{LogEntry, SQLITE_MAGIC, decode_snapshot, log_key, parse_numbered_key, snapshot_key};
use crate::database::storage::apply_entries;
use base64::Engine as _;
use encryption_client::cipher;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

/// Which machines open an encrypted artifact, as kept in `<artifact>/keys/chosen`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Chosen {
    pub epoch: u32,
    pub slots: BTreeMap<String, String>,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub signer: String,
}

/// Whose an artifact is, by its name: `users/<name>`, `groups/<name>`, or `network`.
pub fn owner_of(name: &str) -> Option<&str> {
    if name == "network" || name.starts_with("network/") {
        return Some("network");
    }
    let mut parts = name.splitn(3, '/');
    let kind = parts.next()?;
    let who = parts.next()?;
    if matches!(kind, "users" | "groups") && !who.is_empty() {
        Some(&name[..kind.len() + 1 + who.len()])
    } else {
        None
    }
}

/// The owner and app of what an app keeps for someone: its own artifact (`<owner>/own/<app>`) or one it made
/// (`<owner>/made/<app>/…`).
pub fn keeper(artifact: &str) -> Option<(&str, &str)> {
    let owner = owner_of(artifact)?;
    let rest = artifact.get(owner.len() + 1..)?;
    let (kind, rest) = rest.split_once('/')?;
    let app = rest.split('/').next().filter(|app| !app.is_empty())?;
    match kind {
        "own" if rest == app => Some((owner, app)),
        "made" if rest.len() > app.len() => Some((owner, app)),
        _ => None,
    }
}

fn whom(owner: &str) -> &str {
    if owner == "network" {
        "the network"
    } else {
        owner.rsplit('/').next().unwrap_or(owner)
    }
}

fn whose(owner: &str) -> String {
    format!("{}'s", whom(owner))
}

/// Exact refusal reason and message when the edge didn't hand an encrypted artifact's keys (`encryption.ex` 120-172).
pub fn unopened_refusal(
    artifact: &str,
    owner: &str,
    actor: Option<&str>,
    edge_holds_slot: bool,
) -> (&'static str, String) {
    if edge_holds_slot {
        (
            "NO_SERVER_OPENS_KEY",
            format!(
                "{artifact} is encrypted, and the network's edge didn't hand its keys to this server for this call. It hands them for a call of {}, or a job they allowed while they're away.",
                whose(owner)
            ),
        )
    } else {
        let said = format!("{artifact} is encrypted, and the network's edge doesn't hold {} key for it yet.", whose(owner));
        if actor == Some(owner) {
            (
                "KEY_NOT_SET_UP",
                format!(
                    "Your key isn't set up yet.\n\n{said} A device of yours that holds your key hands it over by itself while its app is open, and so does your passkey, on the network's sign-in page: sign-in_unlock_with_passkey gives the link to open."
                ),
            )
        } else {
            ("NO_SERVER_OPENS_KEY", said)
        }
    }
}

/// Pure state machine for opening an encrypted artifact's keys: try edge -> if missing and a user's signed call has
/// online key-holding devices, ask each holder device in turn (`from_device`) -> retry edge once -> else refuse.
/// Model-checked in `core/runtime/checks/encryption_open.rs`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum OpenState {
    TryEdge,
    AskDevice { index: usize, edge_holds_slot: bool },
    RetryEdge,
    Opened,
    Refused { reason: &'static str },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OpenEvent {
    EdgeOk,
    EdgeNone { edge_holds_slot: bool },
    DeviceHanded,
    DeviceNoHand,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct OpenContext {
    pub is_user_owner: bool,
    pub is_own_call: bool,
    pub has_signed_call: bool,
    pub holders: usize,
}

pub fn open_step(state: &OpenState, ctx: &OpenContext, event: OpenEvent) -> OpenState {
    match (state, event) {
        (OpenState::TryEdge, OpenEvent::EdgeOk) => OpenState::Opened,
        (OpenState::TryEdge, OpenEvent::EdgeNone { edge_holds_slot }) => {
            if ctx.is_user_owner && ctx.has_signed_call && ctx.holders > 0 {
                OpenState::AskDevice { index: 0, edge_holds_slot }
            } else {
                OpenState::Refused { reason: refusal_reason(ctx.is_own_call, edge_holds_slot) }
            }
        }
        (OpenState::AskDevice { .. }, OpenEvent::DeviceHanded) => OpenState::RetryEdge,
        (OpenState::AskDevice { index, edge_holds_slot }, OpenEvent::DeviceNoHand) => {
            if index + 1 < ctx.holders {
                OpenState::AskDevice { index: index + 1, edge_holds_slot: *edge_holds_slot }
            } else {
                OpenState::Refused { reason: refusal_reason(ctx.is_own_call, *edge_holds_slot) }
            }
        }
        (OpenState::RetryEdge, OpenEvent::EdgeOk) => OpenState::Opened,
        (OpenState::RetryEdge, OpenEvent::EdgeNone { edge_holds_slot }) => {
            OpenState::Refused { reason: refusal_reason(ctx.is_own_call, edge_holds_slot) }
        }
        (terminal, _) => terminal.clone(),
    }
}

fn refusal_reason(is_own_call: bool, edge_holds_slot: bool) -> &'static str {
    if !edge_holds_slot && is_own_call {
        "KEY_NOT_SET_UP"
    } else {
        "NO_SERVER_OPENS_KEY"
    }
}

/// The name `artifact` had when its owner's key was made (under `keyed_owner`, if renamed since).
pub fn keyed_name(artifact: &str, owner: &str, keyed_owner: &str) -> String {
    if keyed_owner == owner {
        artifact.to_string()
    } else {
        format!("{keyed_owner}{}", &artifact[owner.len()..])
    }
}

/// Opens an artifact's keys from the base64 `sealed` blob the edge returned for `server_key` and `keyed_artifact`.
pub fn open_sealed_keys(
    own: &iroh::SecretKey,
    server_key: &str,
    keyed_artifact: &str,
    sealed_b64: &str,
) -> Result<Vec<cipher::Key>, String> {
    let sealed = base64::engine::general_purpose::STANDARD
        .decode(sealed_b64)
        .map_err(|e| format!("bad base64 from edge: {e}"))?;
    let about = cipher::for_server(keyed_artifact, server_key);
    let joined = cipher::open(own, &about, &sealed).map_err(|e| format!("{e:#}"))?;
    cipher::split(&joined).map_err(|e| format!("{e:#}"))
}

/// Re-encrypts every blob under `bucket_prefix` encrypted under an epoch older than `epoch`, each by its name as it
/// was sealed (its key less `strip`, and less `blobs/`, where `env.BLOBS` keeps an artifact's), skipping `keys/` and
/// replacing conditionally on the read ETag so concurrent writes aren't overwritten and removed blobs aren't written
/// back (`Encryption.reencrypted/3`). One that doesn't open with the artifact's keys stops it, saying which.
pub fn reencrypt_blobs(
    bucket: &dyn BucketStore,
    bucket_prefix: &str,
    strip: &str,
    codec: &Codec,
    epoch: u32,
) -> Result<u64, String> {
    let keys = bucket.list(bucket_prefix).map_err(|e| e.to_string())?;
    let mut count = 0u64;
    for full in keys {
        let Some(name) = full.strip_prefix(strip) else { continue };
        let name = name.strip_prefix("blobs/").unwrap_or(name);
        if name.contains("/keys/") {
            continue;
        }
        let Some((raw, etag)) = bucket.read(&full).map_err(|e| e.to_string())? else { continue };
        if raw.len() < 5 || raw[0] != 1 {
            continue;
        }
        let was = u32::from_be_bytes(raw[1..5].try_into().unwrap());
        if was >= epoch {
            continue;
        }
        let plaintext = codec.open(name, &raw).map_err(|e| format!("{name} doesn't open with its artifact's keys: {e:#}"))?;
        let sealed = codec.seal(name, &plaintext).map_err(|e| e.to_string())?;
        if matches!(bucket.write_if_match(&full, &sealed, Some(&etag)).map_err(|e| e.to_string())?, WriteStatus::Ok) {
            count += 1;
        }
    }
    Ok(count)
}

/// Builds a `Codec::Encrypted` from keys opened for `owner` (whose key was made under `keyed_owner`).
pub fn codec_from_keys(keys: Vec<cipher::Key>, owner: &str, keyed_owner: &str) -> Codec {
    Codec::Encrypted {
        keys: Arc::new(keys),
        prefix: format!("{owner}/"),
        keyed: format!("{keyed_owner}/"),
    }
}

fn principal_from(subject: &str, caller: Option<&str>) -> Principal {
    let caller_val: Value = caller.and_then(|c| serde_json::from_str(c).ok()).unwrap_or(Value::Null);
    Principal {
        actor: caller_val["user"].as_str().or(caller_val["link"].as_str()).map(String::from),
        subject: Some(subject.to_string()),
        caller: if caller_val.is_null() {
            json!({ "kind": "housekeeping", "permissions": [] })
        } else {
            caller_val
        },
    }
}

impl Server {
    /// The network's edge key and its signed X-Wing key (`/encryption/keys/edge`), cached for this server's run.
    pub(super) async fn edge_machine(&self) -> Result<Option<(String, String)>, String> {
        if let Some(cached) = self.held.edge.lock().unwrap().clone() {
            return Ok(Some(cached));
        }
        if self.config.address.is_none() {
            return Ok(None);
        }
        let (status, answer) = self.ask_edge("/encryption/keys/edge", "{}".into()).await?;
        let found = match (status, answer["edge"].as_str(), answer["x_wing"].as_str()) {
            (200, Some(edge), Some(x_wing)) => Some((edge.to_string(), x_wing.to_string())),
            _ => None,
        };
        if let Some(ref pair) = found {
            *self.held.edge.lock().unwrap() = Some(pair.clone());
        }
        Ok(found)
    }

    /// Reads `<artifact>/keys/chosen` raw from the bucket where `env.BLOBS` keeps it.
    pub(super) async fn read_chosen(&self, artifact: &str) -> Option<Chosen> {
        let bucket = self.config.bucket.clone();
        let key = format!("{}blobs/{artifact}/keys/chosen", self.config.prefix);
        tokio::task::spawn_blocking(move || {
            let (bytes, _) = bucket.read(&key).ok()??;
            serde_json::from_slice::<Chosen>(&bytes).ok()
        })
        .await
        .ok()
        .flatten()
    }

    /// The name `owner`'s key was made under: `owner`, unless they were renamed since (`encryption` DB or One Core blob).
    pub(super) async fn keyed_owner(&self, owner: &str) -> String {
        let actors = self.actors.clone();
        let bucket = self.config.bucket.clone();
        let owner_s = owner.to_string();
        tokio::task::spawn_blocking(move || {
            let id = crate::actor::ActorId::new("encryption", owner_s.clone());
            if let Ok((Some(name), _)) = actors.call(&id, &Codec::Plain, &[], crate::database::lease::Seen::Any, |tx| {
                let rows = tx.exec("select name from key where name is not null", &[], true).unwrap_or_default();
                Ok(rows.first().and_then(|r| r["name"].as_str()).filter(|s| !s.is_empty()).map(String::from))
            }) {
                return name;
            }
            if let Ok(Some((bytes, _))) = bucket.read(&format!("{owner_s}/made/encryption/key/name"))
                && let Ok(name) = String::from_utf8(bytes)
                && !name.is_empty()
            {
                return name;
            }
            owner_s
        })
        .await
        .unwrap_or_else(|_| owner.to_string())
    }

    /// Asks the edge for `artifact`'s keys for `who` (`/encryption/keys/open`), opening them with this server's key.
    pub(super) async fn edge_keys(
        &self,
        owner: &str,
        keyed_owner: &str,
        keyed_artifact: &str,
        chosen: &Chosen,
        who: &Principal,
    ) -> Option<(Codec, u32)> {
        let (edge_key, _) = self.edge_machine().await.ok()??;
        let slot = chosen.slots.get(&edge_key)?;
        let own = self.secret().ok()?;
        let x_wing = cipher::x_wing(&own);
        let signed = who.caller["client"]["signed"].clone();
        let body = json!({
            "keyed": keyed_artifact,
            "slot": slot,
            "x_wing": x_wing,
            "signed": signed,
        });
        let (status, answer) = self.ask_edge("/encryption/keys/open", body.to_string()).await.ok()?;
        if status != 200 {
            return None;
        }
        let sealed = answer["sealed"].as_str()?;
        let keys = open_sealed_keys(&own, &self.config.key, keyed_artifact, sealed).ok()?;
        Some((codec_from_keys(keys, owner, keyed_owner), chosen.epoch))
    }

    /// Online devices of `owner` that hold `owner`'s encryption key (`devices` table in `encryption` DB, or One Core's
    /// `<owner>/made/encryption/key/devices/` blobs), with their current iroh endpoint addresses.
    async fn online_holders(&self, owner: &str) -> Vec<(String, iroh::EndpointAddr)> {
        if !owner.starts_with("users/") {
            return vec![];
        }
        let online: BTreeMap<String, iroh::EndpointAddr> = self
            .devices
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, w)| w.user == owner)
            .map(|(k, w)| (k.clone(), w.address.clone()))
            .collect();
        if online.is_empty() {
            return vec![];
        }
        let actors = self.actors.clone();
        let bucket = self.config.bucket.clone();
        let owner_s = owner.to_string();
        let held: Vec<String> = tokio::task::spawn_blocking(move || {
            let id = crate::actor::ActorId::new("encryption", owner_s.clone());
            if let Ok((devices, _)) = actors.call(&id, &Codec::Plain, &[], crate::database::lease::Seen::Any, |tx| {
                let rows = tx.exec("select device from devices order by device", &[], true).unwrap_or_default();
                Ok(rows.into_iter().filter_map(|r| r["device"].as_str().map(String::from)).collect::<Vec<_>>())
            }) && !devices.is_empty()
            {
                return devices;
            }
            let prefix = format!("{owner_s}/made/encryption/key/devices/");
            bucket
                .list(&prefix)
                .unwrap_or_default()
                .into_iter()
                .filter_map(|k| k.strip_prefix(&prefix).map(String::from))
                .collect()
        })
        .await
        .unwrap_or_default();
        held.into_iter().filter_map(|d| online.get(&d).cloned().map(|addr| (d, addr))).collect()
    }

    /// Asks one online holder device to hand keys over to the edge (`encryption_servers`), without waking it.
    async fn ask_holder(&self, device: &str, address: &iroh::EndpointAddr, signed: &Value) -> bool {
        let Ok(reached) = self.reach(device, address).await else { return false };
        let message = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {
                "name": "encryption_servers",
                "arguments": {},
                "_meta": { "one/signed": signed, "timeout": 20_000 },
            },
        });
        let Ok(Ok(bytes)) = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            reached.ask(message.to_string().as_bytes(), |_| {}),
        )
        .await
        else {
            self.reached.lock().unwrap().remove(device);
            return false;
        };
        let Ok(answer) = serde_json::from_slice::<Value>(&bytes) else { return false };
        answer["result"]["structuredContent"]["artifacts"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    }

    /// Opens an encrypted artifact's codec and epoch for `who`: asks the edge, falls back to an online key-holding
    /// device (`from_device`) for a user's signed call, retries the edge once, and otherwise refuses with One Core's
    /// exact `KEY_NOT_SET_UP` / `NO_SERVER_OPENS_KEY` wording (`encryption.ex` 120-172).
    pub(super) async fn open_encrypted(&self, artifact: &str, who: &Principal) -> Result<(Codec, u32), String> {
        let owner = owner_of(artifact).ok_or_else(|| {
            json!({ "name": "RefusedError", "message": format!("{artifact} has no owner") }).to_string()
        })?;
        let keyed_owner = self.keyed_owner(owner).await;
        let keyed_artifact = keyed_name(artifact, owner, &keyed_owner);
        let signed = &who.caller["client"]["signed"];
        let edge_key = self.edge_machine().await.ok().flatten().map(|(k, _)| k);

        let holders = if owner.starts_with("users/") && signed.is_object() {
            self.online_holders(owner).await
        } else {
            vec![]
        };
        let ctx = OpenContext {
            is_user_owner: owner.starts_with("users/"),
            is_own_call: who.actor.as_deref() == Some(owner),
            has_signed_call: signed.is_object(),
            holders: holders.len(),
        };

        let mut state = OpenState::TryEdge;
        let mut last_edge_holds_slot = false;
        loop {
            match state {
                OpenState::TryEdge | OpenState::RetryEdge => {
                    let chosen = self.read_chosen(artifact).await;
                    last_edge_holds_slot = match (&chosen, &edge_key) {
                        (Some(c), Some(e)) => c.slots.contains_key(e),
                        _ => false,
                    };
                    if let Some(ref c) = chosen
                        && let Some(opened) = self.edge_keys(owner, &keyed_owner, &keyed_artifact, c, who).await
                    {
                        let _ = open_step(&state, &ctx, OpenEvent::EdgeOk);
                        return Ok(opened);
                    }
                    state = open_step(&state, &ctx, OpenEvent::EdgeNone { edge_holds_slot: last_edge_holds_slot });
                }
                OpenState::AskDevice { index, .. } => {
                    let (ref device, ref addr) = holders[index];
                    let handed = self.ask_holder(device, addr, signed).await;
                    state = open_step(&state, &ctx, if handed { OpenEvent::DeviceHanded } else { OpenEvent::DeviceNoHand });
                }
                OpenState::Opened => unreachable!(),
                OpenState::Refused { .. } => {
                    let (reason, message) = unopened_refusal(artifact, owner, who.actor.as_deref(), last_edge_holds_slot);
                    return Err(json!({
                        "name": "StatusError",
                        "code": "failed_precondition",
                        "reason": reason,
                        "message": message,
                    })
                    .to_string());
                }
            }
        }
    }

    /// Synchronous bridge for `Platform::codec` from a V8 thread (which runs its own current-thread tokio runtime).
    pub(super) fn open_encrypted_sync(
        self: &Arc<Self>,
        artifact: &str,
        subject: &str,
        caller: Option<&str>,
    ) -> Result<Codec, String> {
        let me = self.clone();
        let artifact = artifact.to_string();
        let who = principal_from(subject, caller);
        let (tx, rx) = std::sync::mpsc::channel();
        self.rt.spawn(async move {
            let _ = tx.send(me.open_encrypted(&artifact, &who).await.map(|(codec, _)| codec));
        });
        rx.recv().map_err(|e| e.to_string())?
    }

    /// The artifact whose keys encrypt what `app` keeps for an owner, relative to them (its manifest's `encrypted`,
    /// which an app that names another's doesn't load with: `DatabaseOf::of`).
    fn encrypted_with(&self, app: &str) -> Option<String> {
        self.served(app).and_then(|s| crate::bindings::DatabaseOf::of(&s.described["app"]).ok()?.encrypted)
    }

    /// The codec for `app`'s database of `subject` (for `timer.rs` and internal callers).
    pub(super) fn codec_for_db(
        self: &Arc<Self>,
        app: &str,
        subject: &str,
        caller: Option<&str>,
    ) -> Result<Codec, String> {
        let Some(rel) = self.encrypted_with(app) else {
            return Ok(Codec::Plain);
        };
        let artifact = format!("{}/{rel}", subject.trim_end_matches('/'));
        self.open_encrypted_sync(&artifact, subject, caller)
    }

    /// `Artifact.reencrypt()`: encrypts again with the newest epoch's keys each blob of `artifact` (and any encrypted
    /// database backed by `artifact`) that was encrypted under an older epoch, skipping `keys/` and conditional on ETag.
    pub(super) async fn reencrypt_artifact(&self, artifact: &str, who: &Principal) -> Result<Value, String> {
        let (codec, epoch) = self.open_encrypted(artifact, who).await?;
        let bucket = self.config.bucket.clone();
        let prefix = self.config.prefix.clone();
        let owner = owner_of(artifact).unwrap_or_default().to_string();
        // What an app keeps for its owner is encrypted with these keys where it names this artifact (`blob_codec`):
        // its own artifact, what it made and its database. Otherwise, just this artifact's blobs.
        let apps: Vec<String> = self.apps.read().unwrap().keys().cloned().collect();
        let mut prefixes: Vec<String> = apps
            .iter()
            .filter(|app| self.encrypted_with(app).is_some_and(|rel| format!("{owner}/{rel}") == artifact))
            .flat_map(|app| {
                [format!("{prefix}blobs/{owner}/own/{app}/"), format!("{prefix}blobs/{owner}/made/{app}/"), format!("{prefix}{owner}/own/{app}/")]
            })
            .collect();
        if prefixes.is_empty() {
            prefixes.push(format!("{prefix}blobs/{artifact}/"));
        }
        let blobs = tokio::task::spawn_blocking(move || -> Result<u64, String> {
            prefixes.iter().try_fold(0, |total, under| Ok(total + reencrypt_blobs(&*bucket, under, &prefix, &codec, epoch)?))
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(json!({ "epoch": epoch, "blobs": blobs }))
    }

    /// The codec for a blob `key` of `artifact`. What an encrypted app keeps for an owner (its own artifact and
    /// what it made) is encrypted with the keys of the artifact it names, as a Vault item's contents are with its
    /// items' (`Encryption.Codec`), and refused while those aren't handed; another artifact is with its own, where it
    /// has `keys/chosen`. Its `keys/` are never encrypted.
    pub(super) async fn blob_codec(&self, artifact: &str, key: &str, who: &Principal) -> Result<Codec, String> {
        if key.starts_with("keys/") {
            return Ok(Codec::Plain);
        }
        let named = keeper(artifact).and_then(|(owner, app)| Some(format!("{owner}/{}", self.encrypted_with(app)?)));
        let opens = match named {
            Some(named) => named,
            None if self.read_chosen(artifact).await.is_some() => artifact.to_string(),
            None => return Ok(Codec::Plain),
        };
        self.open_encrypted(&opens, who).await.map(|(codec, _)| codec)
    }
}

/// Fetches `artifact`'s keys from the network's edge as the server `own` (`/encryption/keys/edge`, then
/// `/encryption/keys/open`), for `convert network` converting encrypted databases on a server.
pub async fn edge_codec(
    bucket: &dyn BucketStore,
    address: &str,
    own: &iroh::SecretKey,
    artifact: &str,
) -> Result<(Codec, u32), String> {
    let owner = owner_of(artifact).ok_or_else(|| format!("{artifact} has no owner"))?;
    let (status, edge_ans) = edge::ask(address, "/encryption/keys/edge", "{}".into(), own, "network").await?;
    let edge_key = match (status, edge_ans["edge"].as_str()) {
        (200, Some(k)) => k.to_string(),
        _ => return Err(format!("edge /encryption/keys/edge returned {status}")),
    };
    let chosen_bytes = bucket
        .read(&format!("{artifact}/keys/chosen"))
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("{artifact}/keys/chosen is absent"))?
        .0;
    let chosen: Chosen = serde_json::from_slice(&chosen_bytes).map_err(|e| format!("bad keys/chosen: {e}"))?;
    let slot = chosen
        .slots
        .get(&edge_key)
        .ok_or_else(|| format!("edge {edge_key} has no slot in {artifact}/keys/chosen"))?;
    let keyed_owner = bucket
        .read(&format!("{owner}/made/encryption/key/name"))
        .ok()
        .flatten()
        .and_then(|(b, _)| String::from_utf8(b).ok())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| owner.to_string());
    let keyed_artifact = keyed_name(artifact, owner, &keyed_owner);
    let x_wing = cipher::x_wing(own);
    let body = json!({
        "keyed": keyed_artifact,
        "slot": slot,
        "x_wing": x_wing,
        "signed": Value::Null,
    });
    let (status, open_ans) = edge::ask(address, "/encryption/keys/open", body.to_string(), own, "network").await?;
    if status != 200 {
        return Err(format!("edge /encryption/keys/open returned {status}: {open_ans}"));
    }
    let sealed = open_ans["sealed"].as_str().ok_or("edge /encryption/keys/open missing sealed")?;
    let server_key = own.public().to_string();
    let keys = open_sealed_keys(own, &server_key, &keyed_artifact, sealed)?;
    Ok((codec_from_keys(keys, owner, &keyed_owner), chosen.epoch))
}

/// Rebuilds an encrypted One Core (Elixir) SQLite database at `prefix` (e.g. `users/alice/made/vault/items/`) into
/// `out_file`, decrypting its newest snapshot and subsequent ETF log entries with `codec`. Returns `true` if a
/// database existed and was rebuilt.
pub fn rebuild_encrypted_elixir_db(
    bucket: &dyn BucketStore,
    prefix: &str,
    codec: &Codec,
    out_file: &Path,
    decode_etf: impl Fn(&[u8]) -> anyhow::Result<LogEntry>,
) -> anyhow::Result<bool> {
    let numbers = |kind: &str| -> anyhow::Result<Vec<u64>> {
        let mut n: Vec<u64> = bucket
            .list(&format!("{prefix}{kind}/"))?
            .iter()
            .filter_map(|k| parse_numbered_key(k))
            .collect();
        n.sort();
        Ok(n)
    };
    let (snapshots, logs) = (numbers("snapshot")?, numbers("log")?);
    let _ = std::fs::remove_file(out_file);
    let from = snapshots.last().copied().unwrap_or(0);
    if from > 0 {
        let key = snapshot_key(prefix, from);
        let (raw, _) = bucket.read(&key)?.ok_or_else(|| anyhow::anyhow!("snapshot {key} is gone"))?;
        let plain = codec.open(&key, &raw)?;
        anyhow::ensure!(plain.starts_with(SQLITE_MAGIC), "decrypted snapshot {key} is not SQLite");
        std::fs::write(out_file, &plain)?;
    }
    let mut entries = Vec::new();
    for number in logs.into_iter().filter(|n| *n > from) {
        let key = log_key(prefix, number);
        let Some((raw, _)) = bucket.read(&key)? else { continue };
        let plain = codec.open(&key, &raw)?;
        entries.push(decode_etf(&plain)?);
    }
    if entries.iter().any(|e| e.size.is_some()) {
        apply_entries(&entries, out_file)?;
    }
    Ok(out_file.exists())
}

/// Reads back an encrypted runtime database at `prefix` (e.g. `users/alice/own/vault/` inside `Prefixed("runtime/")`)
/// into `out_file`, decrypting its newest zstd snapshot and subsequent CBOR+zstd log entries with `codec`.
pub fn read_back_encrypted_runtime_db(
    bucket: &dyn BucketStore,
    prefix: &str,
    codec: &Codec,
    out_file: &Path,
) -> anyhow::Result<()> {
    let numbers = |kind: &str| -> anyhow::Result<Vec<u64>> {
        let mut n: Vec<u64> = bucket
            .list(&format!("{prefix}{kind}/"))?
            .iter()
            .filter_map(|k| parse_numbered_key(k))
            .collect();
        n.sort();
        Ok(n)
    };
    let _ = std::fs::remove_file(out_file);
    let from = numbers("snapshot")?.last().copied().unwrap_or(0);
    if from > 0 {
        let key = snapshot_key(prefix, from);
        let (raw, _) = bucket.read(&key)?.ok_or_else(|| anyhow::anyhow!("snapshot {key} is gone"))?;
        let plain = codec.open(&key, &raw)?;
        decode_snapshot(plain.as_slice(), std::fs::File::create(out_file)?)?;
    }
    let mut entries = Vec::new();
    for number in numbers("log")?.into_iter().filter(|n| *n > from) {
        let key = log_key(prefix, number);
        let (raw, _) = bucket.read(&key)?.ok_or_else(|| anyhow::anyhow!("log {key} is gone"))?;
        let plain = codec.open(&key, &raw)?;
        entries.push(LogEntry::decode(&plain)?);
    }
    apply_entries(&entries, out_file)
}

/// Compares every non-internal table's sorted rows between two SQLite files, row for row.
pub fn compare_sqlite_rows(a: &Path, b: &Path) -> anyhow::Result<bool> {
    fn rows(file: &Path) -> anyhow::Result<BTreeMap<String, Vec<String>>> {
        let db = rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let tables: BTreeSet<String> = db
            .prepare(
                "select name from main.sqlite_schema where type = 'table' and name not like 'sqlite_%' and name not in ('actor_alarm', 'database_alarm', 'database_timers', 'database_scheduled', 'events_log')",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let mut all = BTreeMap::new();
        for table in tables {
            let mut stmt = db.prepare(&format!("select * from \"{table}\""))?;
            let width = stmt.column_count();
            let mut list: Vec<String> = stmt
                .query_map([], |r| (0..width).map(|i| r.get::<_, rusqlite::types::Value>(i)).collect::<rusqlite::Result<Vec<_>>>())?
                .map(|row| row.map(|values| format!("{values:?}")))
                .collect::<rusqlite::Result<_>>()?;
            list.sort();
            all.insert(table, list);
        }
        Ok(all)
    }
    Ok(rows(a)? == rows(b)?)
}
