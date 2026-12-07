//! Which machines open an encrypted artifact, as its owner last chose them on the sign-in page or a device of theirs
//! (`encryption_store`, which the edge keeps: `core/edge/encryption/tools.ts`): the blob `<artifact>/keys/chosen` beside
//! what it encrypts. A server reads it to open the artifact's keys.
use crate::database::bucket::BucketStore;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A choice as it's kept in `<artifact>/keys/chosen`: the epoch, each machine's slot (the artifact's keys encrypted
/// to it, base64), and the owner's signature of which.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Chosen {
    pub epoch: u32,
    pub slots: BTreeMap<String, String>,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub signer: String,
}

/// What's chosen of `artifact`, with the etag it was read at, or `None` before any choice.
pub fn read_chosen(bucket: &dyn BucketStore, artifact: &str) -> Result<Option<(Chosen, String)>, String> {
    let key = format!("{artifact}/keys/chosen");
    let Some((bytes, etag)) = bucket.read(&key).map_err(|e| e.to_string())? else { return Ok(None) };
    let chosen = serde_json::from_slice::<Chosen>(&bytes).map_err(|e| e.to_string())?;
    Ok(Some((chosen, etag)))
}
