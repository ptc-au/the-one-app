//! Encrypted artifacts and databases: One Core's Encryption (`encryption_*` tools), key-choice storage (`chosen`),
//! and opening an artifact's keys from the network's edge (`/encryption/keys/open`) for one call and letting go of
//! them with the call (`Codec::Encrypted`).
pub mod chosen;
mod tools;

pub use chosen::{Choice, Chosen, keep_chosen, parse_choice, read_chosen};

use super::{Principal, Server};
use crate::database::bucket::{BucketStore, Codec, WriteStatus};
use base64::Engine as _;
use encryption::cipher;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// The migrations of an `encryption` database, one per owner (`ActorId`: app `encryption`, key `users/<name>`,
/// `groups/<name>`, or `network`). Exact 5-statement order matches existing live databases (`pragma user_version = 5`).
pub(super) const SCHEMA: [&str; 5] = [
    r#"create table key (id integer primary key check (id = 1), "check" text not null, name text)"#,
    "create table devices (device text primary key, name text not null, slot text not null)",
    "create table asking (device text primary key, name text not null, x_wing text)",
    "create table owners (who text primary key, slot text not null)",
    "create table encrypted (artifact text primary key)",
];

/// Whose an artifact is, by its name: `users/<name>`, `groups/<name>`, or `network`.
pub fn owner_of(name: &str) -> Option<&str> {
    if name == "network" || name.starts_with("network/") {
        return Some("network");
    }
    let mut parts = name.splitn(3, '/');
    let kind = parts.next()?;
    let who = parts.next()?;
    if matches!(kind, "users" | "groups") && !who.is_empty() { Some(&name[..kind.len() + 1 + who.len()]) } else { None }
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

pub(super) fn whom(owner: &str) -> &str {
    if owner == "network" { "the network" } else { owner.rsplit('/').next().unwrap_or(owner) }
}

pub(super) fn whose(owner: &str) -> String {
    format!("{}'s", whom(owner))
}

/// Exact refusal reason and message when the edge didn't hand an encrypted artifact's keys.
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
        let said =
            format!("{artifact} is encrypted, and the network's edge doesn't hold {} key for it yet.", whose(owner));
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
    if !edge_holds_slot && is_own_call { "KEY_NOT_SET_UP" } else { "NO_SERVER_OPENS_KEY" }
}

/// The name `artifact` had when its owner's key was made (under `keyed_owner`, if renamed since).
pub fn keyed_name(artifact: &str, owner: &str, keyed_owner: &str) -> String {
    if keyed_owner == owner { artifact.to_string() } else { format!("{keyed_owner}{}", &artifact[owner.len()..]) }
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
/// was sealed (its key less `strip` where the runtime keeps a database, as it is where `env.BLOBS` keeps a blob), skipping `keys/` and
/// replacing conditionally on the read ETag so concurrent writes aren't overwritten and removed blobs aren't written
/// back. One that doesn't open with the artifact's keys stops it, saying which.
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
        let name = full.strip_prefix(strip).unwrap_or(&full);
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
        let plaintext =
            codec.open(name, &raw).map_err(|e| format!("{name} doesn't open with its artifact's keys: {e:#}"))?;
        let sealed = codec.seal(name, &plaintext).map_err(|e| e.to_string())?;
        if matches!(bucket.write_if_match(&full, &sealed, Some(&etag)).map_err(|e| e.to_string())?, WriteStatus::Ok) {
            count += 1;
        }
    }
    Ok(count)
}

/// Builds a `Codec::Encrypted` from keys opened for `owner` (whose key was made under `keyed_owner`).
pub fn codec_from_keys(keys: Vec<cipher::Key>, owner: &str, keyed_owner: &str) -> Codec {
    Codec::Encrypted { keys: Arc::new(keys), prefix: format!("{owner}/"), keyed: format!("{keyed_owner}/") }
}

fn principal_from(subject: &str, caller: Option<&str>) -> Principal {
    let caller_val: Value = caller.and_then(|c| serde_json::from_str(c).ok()).unwrap_or(Value::Null);
    Principal {
        actor: caller_val["user"].as_str().or(caller_val["link"].as_str()).map(String::from),
        subject: Some(subject.to_string()),
        caller: if caller_val.is_null() { json!({ "kind": "housekeeping", "permissions": [] }) } else { caller_val },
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
        let artifact = artifact.to_string();
        tokio::task::spawn_blocking(move || read_chosen(&*bucket, &artifact).ok().flatten().map(|(c, _)| c))
            .await
            .ok()
            .flatten()
    }

    /// The name `owner`'s key was made under: `owner`, unless they were renamed since (the `encryption` database's).
    pub(super) async fn keyed_owner(&self, owner: &str) -> String {
        let owner_s = owner.to_string();
        self.encryption_db(owner, move |tx| {
            let rows = tx.exec("select name from key where name is not null", &[], true).unwrap_or_default();
            Ok(rows
                .first()
                .and_then(|r| r["name"].as_str())
                .filter(|s| !s.is_empty())
                .map(String::from)
                .unwrap_or(owner_s.clone()))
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

    /// Online devices of `owner` that hold `owner`'s encryption key (the `encryption` database's `devices`), with
    /// their current iroh endpoint addresses.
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
        let held = self
            .encryption_db(owner, |tx| {
                let rows = tx.exec("select device from devices order by device", &[], true).unwrap_or_default();
                Ok(rows.into_iter().filter_map(|r| r["device"].as_str().map(String::from)).collect::<Vec<_>>())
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
        answer["result"]["structuredContent"]["artifacts"].as_array().is_some_and(|a| !a.is_empty())
    }

    /// Opens an encrypted artifact's codec and epoch for `who`: asks the edge, falls back to an online key-holding
    /// device (`from_device`) for a user's signed call, retries the edge once, and otherwise refuses with One Core's
    /// exact `KEY_NOT_SET_UP` / `NO_SERVER_OPENS_KEY` wording.
    pub(super) async fn open_encrypted(&self, artifact: &str, who: &Principal) -> Result<(Codec, u32), String> {
        let owner = owner_of(artifact).ok_or_else(|| {
            json!({ "name": "RefusedError", "message": format!("{artifact} has no owner") }).to_string()
        })?;
        let keyed_owner = self.keyed_owner(owner).await;
        let keyed_artifact = keyed_name(artifact, owner, &keyed_owner);
        let signed = &who.caller["client"]["signed"];
        let edge_key = self.edge_machine().await.ok().flatten().map(|(k, _)| k);

        let mut holders = vec![];
        let mut ctx = OpenContext {
            is_user_owner: owner.starts_with("users/"),
            is_own_call: who.actor.as_deref() == Some(owner),
            has_signed_call: signed.is_object(),
            holders: 0,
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
                        return Ok(opened);
                    }
                    // Which of its owner's devices to ask, once the edge first has none to hand.
                    if state == OpenState::TryEdge && ctx.is_user_owner && ctx.has_signed_call {
                        holders = self.online_holders(owner).await;
                        ctx.holders = holders.len();
                    }
                    state = open_step(&state, &ctx, OpenEvent::EdgeNone { edge_holds_slot: last_edge_holds_slot });
                }
                OpenState::AskDevice { index, .. } => {
                    let (ref device, ref addr) = holders[index];
                    let handed = self.ask_holder(device, addr, signed).await;
                    state =
                        open_step(&state, &ctx, if handed { OpenEvent::DeviceHanded } else { OpenEvent::DeviceNoHand });
                }
                OpenState::Opened => unreachable!(),
                OpenState::Refused { .. } => {
                    let (reason, message) =
                        unopened_refusal(artifact, owner, who.actor.as_deref(), last_edge_holds_slot);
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
        if app == "vault" {
            return Some("made/vault/items".to_string());
        }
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
        let mut apps: Vec<String> = self.apps.read().unwrap().keys().cloned().collect();
        if !apps.iter().any(|a| a == "vault") {
            apps.push("vault".to_string());
        }
        let mut prefixes: Vec<String> = apps
            .iter()
            .filter(|app| self.encrypted_with(app).is_some_and(|rel| format!("{owner}/{rel}") == artifact))
            .flat_map(|app| {
                [format!("{owner}/own/{app}/"), format!("{owner}/made/{app}/"), format!("{prefix}{owner}/own/{app}/")]
            })
            .collect();
        if prefixes.is_empty() {
            prefixes.push(format!("{artifact}/"));
        }
        let blobs = tokio::task::spawn_blocking(move || -> Result<u64, String> {
            prefixes
                .iter()
                .try_fold(0, |total, under| Ok(total + reencrypt_blobs(&*bucket, under, &prefix, &codec, epoch)?))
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
