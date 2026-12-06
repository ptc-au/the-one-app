//! Each owner's App Library, as an iPhone's: the apps added for a user, a group or everyone (`network`), from the App
//! Store, beside those deployed for them. Adding or removing one only writes its owner's list,
//! `network/library/<owner>`, so it's at once, and builds nothing.
//!
//! It's One Core's, not Home Screen's, because it decides who an app from the App Store runs for (`visible`), which
//! every request asks: an app added from outside the network (`Served::stored`) runs only for whoever's App Library has
//! it, so one person adding a stranger's code puts it in front of no one else.
use super::{Principal, Served, Server};
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::sync::Arc;

fn refused(why: impl Into<String>) -> String {
    json!({ "name": "RefusedError", "message": why.into() }).to_string()
}

fn key(owner: &str) -> String {
    format!("network/library/{owner}")
}

/// An owner's App Library as it's kept: the artifacts of the apps added for them (`network/apps/notes`).
pub type Added = BTreeSet<String>;

impl Served {
    /// Whether it's in the App Store from outside the network: added from a git URL by anyone, built once for the
    /// network and untrusted, so it runs only where an App Library has it. The network's own apps are trusted
    /// (`Server::trusted`), so an untrusted one of the network's is one of these.
    pub fn stored(&self) -> bool {
        self.owner == "network" && self.untrusted.is_some()
    }

    /// Whether it's in `owner`'s App Library: deployed for them, but for one from the App Store, or added for them.
    pub fn in_library(&self, owner: &str, added: &Added) -> bool {
        (self.owner == owner && !self.stored()) || added.contains(&format!("{}/apps/{}", self.owner, self.name))
    }
}

impl Server {
    /// What's been added to `owner`'s App Library, as last read from the bucket. A bucket that can't say is an error,
    /// so an app from the App Store doesn't run for someone it couldn't tell had added it.
    pub async fn added(&self, owner: &str) -> Result<Added, String> {
        if let Some(added) = self.libraries.lock().unwrap().get(owner) {
            return Ok(added.clone());
        }
        let (bucket, at) = (self.config.bucket.clone(), key(owner));
        let read = tokio::task::spawn_blocking(move || bucket.read(&at))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let added: Added = read
            .and_then(|(blob, _)| serde_json::from_slice::<Value>(&blob).ok())
            .and_then(|kept| serde_json::from_value(kept["apps"].clone()).ok())
            .unwrap_or_default();
        self.libraries.lock().unwrap().insert(owner.to_string(), added.clone());
        Ok(added)
    }

    /// Forgets every App Library read, as another server may have changed one: each is read again when it's next asked.
    pub fn forget_libraries(&self) {
        self.libraries.lock().unwrap().clear();
    }

    /// `library_add` and `library_remove`: puts the app `artifact` in the App Library of whoever the call is
    /// for, or takes it out, by one of their owners. It's added where whoever adds it finds it in the App Store; one
    /// deployed for them is theirs already, and goes by being deleted.
    pub(super) async fn library_tool(
        self: &Arc<Self>,
        artifact: &str,
        add: bool,
        who: &Principal,
    ) -> Result<Value, String> {
        let actor = who.actor.clone().ok_or_else(|| refused("An App Library is changed by a person"))?;
        let owner = who.subject.clone().unwrap_or_else(|| actor.clone());
        if owner != actor {
            self.reaches(&actor, "owner", &owner).await.map_err(refused)?;
        }
        let found =
            self.apps.read().unwrap().values().find(|a| format!("{}/apps/{}", a.owner, a.name) == artifact).cloned();
        let Some(app) = found else {
            return Err(refused(format!("{artifact} isn't in the App Store. `app-store_marketplace` lists what is.")));
        };
        if app.owner == owner && !app.stored() {
            return Err(refused(match add {
                true => format!("{artifact} is deployed for {owner}, so it's in their App Library already."),
                false => format!(
                    "{artifact} is deployed for {owner}: it leaves their App Library as it's deleted (`soft-delete delete`)."
                ),
            }));
        }
        let mut viewer = self.viewer(Some(&actor));
        if add && !app.stored() && viewer.sees(&app).await.is_none() {
            return Err(refused(format!("{artifact} isn't in the App Store for you, so you can't add it.")));
        }
        let (bucket, at) = (self.config.bucket.clone(), key(&owner));
        let artifact_ = artifact.to_string();
        let added = tokio::task::spawn_blocking(move || -> Result<Added, String> {
            // Written over what was read, so two changes at once both land: the second reads the first's again.
            loop {
                let read = bucket.read(&at).map_err(|e| e.to_string())?;
                let tag = read.as_ref().map(|(_, tag)| tag.clone());
                let mut added: Added = read
                    .and_then(|(blob, _)| serde_json::from_slice::<Value>(&blob).ok())
                    .and_then(|kept| serde_json::from_value(kept["apps"].clone()).ok())
                    .unwrap_or_default();
                let changed = if add { added.insert(artifact_.clone()) } else { added.remove(&artifact_) };
                if !changed {
                    return Ok(added);
                }
                let body = json!({ "apps": added }).to_string();
                let written = match &tag {
                    Some(tag) => bucket.write_if_match(&at, body.as_bytes(), Some(tag)),
                    None => bucket.write_if_absent(&at, body.as_bytes()),
                }
                .map_err(|e| e.to_string())?;
                if matches!(written, crate::database::bucket::WriteStatus::Ok) {
                    return Ok(added);
                }
            }
        })
        .await
        .map_err(|e| e.to_string())??;
        self.libraries.lock().unwrap().insert(owner.clone(), added);
        // What runs for them changed: their clients list the apps again, and the network's other servers read it again.
        self.told_apps();
        let me = self.clone();
        tokio::spawn(async move { me.tell_servers("one/deployed", json!({})).await });
        Ok(json!({ "app": artifact, "for": owner, "added": add }))
    }
}
