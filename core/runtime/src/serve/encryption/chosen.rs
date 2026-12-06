//! Which machines open an encrypted artifact, as its owner last chose them on the sign-in page or a device of theirs
//! (`encryption_store`): the blob `<artifact>/keys/chosen` beside what it encrypts, so a choice is replaced whole or
//! not at all, and an older one that stalled can't take off a machine a newer one kept.
use crate::database::bucket::{BucketStore, WriteStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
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

/// A choice as a device sends it: over the one at epoch `was`, at `was` or the one after.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    pub epoch: u32,
    pub was: u32,
    pub slots: BTreeMap<String, String>,
    pub signature: String,
    pub signer: String,
}

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

pub(crate) fn is_key(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_base64(s: &str) -> bool {
    if !s.len().is_multiple_of(4) {
        return false;
    }
    let trimmed = s.trim_end_matches('=');
    let pad = s.len() - trimmed.len();
    pad <= 2
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

/// Validates and parses an artifact choice object from `encryption_store`.
pub fn parse_choice(given: &Value) -> Result<(String, Choice), String> {
    let invalid = || refused("That isn't an artifact's keys as the sign-in page encrypts them with your passkey.");
    let Some(artifact) = given["artifact"].as_str() else { return Err(invalid()) };
    let Some(signature) = given["signature"].as_str() else { return Err(invalid()) };
    let Some(signer) = given["signer"].as_str() else { return Err(invalid()) };
    let Some(was_u64) = given["was"].as_u64() else { return Err(invalid()) };
    let Some(epoch_u64) = given["epoch"].as_u64() else { return Err(invalid()) };
    if epoch_u64 != was_u64 && epoch_u64 != was_u64.saturating_add(1) {
        return Err(invalid());
    }
    let (Ok(was), Ok(epoch)) = (u32::try_from(was_u64), u32::try_from(epoch_u64)) else { return Err(invalid()) };
    let Some(raw_slots) = given["slots"].as_object() else { return Err(invalid()) };
    let mut slots = BTreeMap::new();
    for (machine, slot) in raw_slots {
        let Some(slot) = slot.as_str() else { return Err(invalid()) };
        if !is_key(machine) || !is_base64(slot) {
            return Err(invalid());
        }
        slots.insert(machine.clone(), slot.to_string());
    }
    Ok((
        artifact.to_string(),
        Choice { epoch, was, slots, signature: signature.to_string(), signer: signer.to_string() },
    ))
}

/// What's chosen of `artifact`, with the etag it was read at, or `None` before any choice.
pub fn read_chosen(bucket: &dyn BucketStore, artifact: &str) -> Result<Option<(Chosen, String)>, String> {
    let key = format!("{artifact}/keys/chosen");
    let Some((bytes, etag)) = bucket.read(&key).map_err(|e| e.to_string())? else { return Ok(None) };
    let chosen = serde_json::from_slice::<Chosen>(&bytes).map_err(|e| e.to_string())?;
    Ok(Some((chosen, etag)))
}

/// Keeps `given` over the choice it was made from, and returns the machines that one had. Of two devices that chose
/// from one epoch at once, one keeps theirs, and the other is told. Checked in every interleaving the bucket could take
/// its calls in (`core/runtime/checks/encryption_keys.rs`).
pub fn keep_chosen(bucket: &dyn BucketStore, artifact: &str, given: &Choice) -> Result<Vec<String>, String> {
    let key = format!("{artifact}/keys/chosen");
    let choice = json!({
        "epoch": given.epoch,
        "slots": given.slots,
        "signature": given.signature,
        "signer": given.signer,
    })
    .to_string();
    let had = read_chosen(bucket, artifact)?;
    let status = match &had {
        Some((c, etag)) if c.epoch == given.was => {
            bucket.write_if_match(&key, choice.as_bytes(), Some(etag)).map_err(|e| e.to_string())?
        }
        None if given.was == 0 => bucket.write_if_absent(&key, choice.as_bytes()).map_err(|e| e.to_string())?,
        _ => WriteStatus::Exists,
    };
    if !matches!(status, WriteStatus::Ok) {
        return Err(refused(format!(
            "Which servers open {artifact} was changed from another device just now. Look, and do this again."
        )));
    }
    Ok(had.map(|(c, _)| c.slots.into_keys().collect()).unwrap_or_default())
}
