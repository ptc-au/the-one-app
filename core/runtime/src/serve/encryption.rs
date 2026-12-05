//! Encrypted artifacts and databases: opening an artifact's keys from the network's edge (`/encryption/keys/open`)
//! for one call and letting go of them with the call (`Codec::Encrypted`).
use super::{Principal, Server};
use crate::database::bucket::{BucketStore, Codec};
use base64::Engine as _;
use encryption_client::cipher;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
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

    /// Opens an encrypted artifact's codec and epoch for `who`, refusing if the edge doesn't hand its keys.
    pub(super) async fn open_encrypted(&self, artifact: &str, who: &Principal) -> Result<(Codec, u32), String> {
        let owner = owner_of(artifact).ok_or_else(|| {
            json!({ "name": "RefusedError", "message": format!("{artifact} has no owner") }).to_string()
        })?;
        let keyed_owner = self.keyed_owner(owner).await;
        let keyed_artifact = keyed_name(artifact, owner, &keyed_owner);

        if let Some(chosen) = self.read_chosen(artifact).await
            && let Some(opened) = self.edge_keys(owner, &keyed_owner, &keyed_artifact, &chosen, who).await
        {
            return Ok(opened);
        }

        Err(json!({
            "name": "StatusError",
            "code": "failed_precondition",
            "reason": "NO_SERVER_OPENS_KEY",
            "message": format!("{artifact} is encrypted, and the network's edge didn't hand its keys to this server for this call."),
        })
        .to_string())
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

    /// The codec for `app`'s database of `subject` (for `timer.rs` and internal callers).
    pub(super) fn codec_for_db(
        self: &Arc<Self>,
        app: &str,
        subject: &str,
        caller: Option<&str>,
    ) -> Result<Codec, String> {
        let encrypted = self.served(app).and_then(|s| match &s.described["app"]["encrypted"] {
            Value::Bool(true) => Some(format!("own/{app}")),
            Value::String(rel) => Some(rel.clone()),
            _ => None,
        });
        let Some(rel) = encrypted else {
            return Ok(Codec::Plain);
        };
        let artifact = format!("{}/{rel}", subject.trim_end_matches('/'));
        self.open_encrypted_sync(&artifact, subject, caller)
    }

    /// The codec for a blob `key` of `artifact`: `Codec::Plain` for `keys/*` or unencrypted artifacts,
    /// `Codec::Encrypted` when `artifact` has `keys/chosen`.
    pub(super) async fn blob_codec(&self, artifact: &str, key: &str, who: &Principal) -> Result<Codec, String> {
        if key.starts_with("keys/") {
            return Ok(Codec::Plain);
        }
        if self.read_chosen(artifact).await.is_none() {
            return Ok(Codec::Plain);
        }
        self.open_encrypted(artifact, who).await.map(|(codec, _)| codec)
    }
}
