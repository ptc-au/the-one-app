//! `env.BLOBS` on a device: asked of its server as its person's own request (`one/platform`), which keeps each blob as it
//! was put. What's encrypted is encrypted and opened here, with keys this device derives from the key of the artifact's
//! owner that it holds (`encryption::artifact_keys`), so no server and not the edge ever has them: a Vault item's
//! contents (a Chrome profile) are, as they are kept in the bucket.
use super::{Device, refused};
use crate::bindings::{PlatformAnswer, PlatformCall};
use anyhow::Result;
use base64::Engine as _;
use encryption::cipher;
use serde_json::Value;
use std::sync::Arc;

enum Codec {
    Encrypted { keys: Arc<Vec<cipher::Key>>, prefix: String, keyed: String },
}

impl Codec {
    fn seal(&self, name: &str, data: &[u8]) -> Result<Vec<u8>> {
        let Self::Encrypted { keys, .. } = self;
        cipher::encrypt(keys, &self.keyed(name), data)
    }

    fn open(&self, name: &str, blob: &[u8]) -> Result<Vec<u8>> {
        let Self::Encrypted { keys, .. } = self;
        cipher::decrypt(keys, &self.keyed(name), blob)
    }

    fn keyed(&self, name: &str) -> String {
        let Self::Encrypted { prefix, keyed, .. } = self;
        if prefix != keyed
            && let Some(rest) = name.strip_prefix(prefix.as_str())
        {
            return format!("{keyed}{rest}");
        }
        name.to_string()
    }
}

/// The artifact whose keys encrypt what's in `artifact`: a Vault item's contents, or what the Vault keeps beside them, are
/// encrypted with the keys of the owner's `made/vault/items`. What's in any other isn't encrypted.
fn encrypted_with(artifact: &str) -> Option<String> {
    let owner = encryption::owner_of(artifact)?;
    let (kind, rest) = artifact.get(owner.len() + 1..)?.split_once('/')?;
    let app = rest.split('/').next().filter(|app| !app.is_empty())?;
    let kept = match kind {
        "own" => rest == app,
        "made" => rest.len() > app.len(),
        _ => false,
    };
    (kept && app == "vault").then(|| format!("{owner}/made/vault/items"))
}

impl Device {
    /// The codec for what's in `artifact`: none where nothing is encrypted there.
    async fn codec(&self, artifact: &str) -> Result<Option<Codec>, String> {
        let Some(keys) = encrypted_with(artifact) else { return Ok(None) };
        let client = self.client.get().ok_or_else(|| refused("This device's client isn't open yet."))?;
        let (opened, keyed) = encryption::artifact_keys(client, &keys).await.map_err(|e| refused(format!("{e:#}")))?;
        let owner = encryption::owner_of(&keys).unwrap_or_default();
        Ok(Some(Codec::Encrypted { keys: Arc::new(opened), prefix: format!("{owner}/"), keyed: format!("{keyed}/") }))
    }

    /// What the blob `name`, of `artifact`, held when `sealed` was kept: opened with the keys of what it's encrypted with.
    pub async fn opened(&self, artifact: &str, name: &str, sealed: &[u8]) -> Result<Vec<u8>, String> {
        match self.codec(artifact).await? {
            Some(codec) => codec.open(name, sealed).map_err(|e| refused(format!("{e:#}"))),
            None => Ok(sealed.to_vec()),
        }
    }

    /// What the blob `name`, of `artifact`, is kept as for `plain`: sealed with the keys of what it's encrypted with.
    pub async fn sealed(&self, artifact: &str, name: &str, plain: &[u8]) -> Result<Vec<u8>, String> {
        match self.codec(artifact).await? {
            Some(codec) => codec.seal(name, plain).map(Into::into).map_err(|e| refused(format!("{e:#}"))),
            None => Ok(plain.to_vec()),
        }
    }

    /// A call of `env.BLOBS` or `env.ARTIFACTS`: its server's answer, where a blob that's encrypted is put sealed and got opened.
    pub(super) async fn blobs(self: Arc<Self>, call: PlatformCall) -> PlatformAnswer {
        let client = self.client.get().ok_or_else(|| refused("This device's client isn't open yet."))?;
        let op = call.what.split_once('.').map_or("", |(_, op)| op);
        let artifact = call.args["artifact"].as_str().unwrap_or_default().to_string();
        let name = format!("{artifact}/{}", call.args["key"].as_str().unwrap_or_default());
        let sealing = call.what.starts_with("blobs.") && matches!(op, "get" | "put");
        let codec = if sealing { self.codec(&artifact).await? } else { None };
        let b64 = base64::engine::general_purpose::STANDARD;
        let (plain, body) = (call.body.as_ref().map(|b| b.len()), call.body.clone());
        let body = match (&codec, op, body) {
            (Some(codec), "put", Some(body)) => Some(codec.seal(&name, &body).map_err(|e| refused(format!("{e:#}")))?.into()),
            (_, _, body) => body,
        };
        let params = serde_json::json!({
            "app": call.app, "what": call.what, "args": call.args, "body": body.map(|b| b64.encode(b)),
        });
        let answer = client.request("one/platform", params).await.map_err(|e| format!("{e:#}"))?;
        let mut value = answer["value"].clone();
        let mut bytes = answer["body"].as_str().map(|b| b64.decode(b)).transpose().map_err(|e| e.to_string())?;
        if let Some(codec) = &codec {
            match op {
                "get" if bytes.is_some() => {
                    let opened = codec.open(&name, bytes.as_deref().unwrap_or_default()).map_err(|e| refused(format!("{e:#}")))?;
                    value["size"] = Value::from(opened.len());
                    bytes = Some(opened);
                }
                "put" => value["size"] = Value::from(plain.unwrap_or_default()),
                _ => {}
            }
        }
        Ok((value, bytes.map(Into::into)))
    }
}
