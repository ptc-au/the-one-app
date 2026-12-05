//! The apps the network has deployed, as its bucket says: `network/deployed/<owner>/<name>` lists each, and a listing
//! One Core wrote names the build that's live (`generation` and `code`, `<commit>.<generation>`), where it was
//! deployed from and whether it's trusted. The source it was deployed from is kept beside its builds as a zip
//! (`<owner>/apps/<name>/commits/<commit>/<generation>/source.zip`, `OneCore.Apps.Store.source_key`), so a server
//! builds the app from the bucket, whatever repo it came from, and a deploy or an update, which writes a listing, is
//! followed as it's listed. An app whose listing is gone is unloaded, as restoring it puts the listing back (Soft Delete).
//!
//! An app deployed here (`env.APPS.deploy`) writes a listing with no generation, which One Core reads as no version,
//! and keeps its source in this server's work folder (`deployed.json`).
use super::Server;
use crate::apps::Built;
use crate::database::bucket::BucketStore;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

/// How often the listings are looked at, in seconds. Each look is one listing of the bucket and a read of each blob.
pub const EVERY: u64 = 30;

const PREFIX: &str = "network/deployed/";

/// What an app was last loaded from: its listing and the build it names. One that couldn't be built, or has no
/// `v8/` and so isn't the runtime's to serve, isn't tried again until its listing names another build.
pub struct Seen {
    pub key: String,
    pub code: String,
    pub loaded: bool,
}

/// A listing One Core wrote.
struct Listing {
    key: String,
    /// Whose it is: `users/<name>`, `groups/<name>` or `network`.
    owner: String,
    name: String,
    code: String,
    from: Value,
    trusted: bool,
}

impl Listing {
    /// A network's app runs for everyone, a group's for its members and a user's for them: where two list the same
    /// name, the broadest is the one served.
    fn rank(&self) -> u8 {
        match self.owner.split('/').next() {
            Some("network") => 0,
            Some("groups") => 1,
            _ => 2,
        }
    }
}

impl Server {
    /// The apps deployed here, by name: where each came from, whether it's trusted, and which listing lists it.
    pub(super) fn deployed_here(&self) -> serde_json::Map<String, Value> {
        std::fs::read(self.config.work.join("deployed.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// Where Images' code is, which an app imports as `images`: its folder among the apps listed (`apps::unpack`).
    pub(super) fn images(&self) -> Option<std::path::PathBuf> {
        Some(self.config.work.join("apps/images/v8")).filter(|folder| folder.is_dir())
    }

    /// Stops serving `app`: calls to it are refused from now, and its programs on this server end, as its process does.
    pub fn unload(&self, app: &str) {
        self.apps.write().unwrap().remove(app);
        self.held.programs.stop_all(app);
    }

    /// Looks at the bucket's listings once, and loads, replaces and unloads apps to match.
    pub async fn listings(self: &Arc<Self>) -> anyhow::Result<()> {
        // One look at a time: the server's start and its timer look at once, and the second finds the first's work done.
        let mut seen = self.listed.lock().await;
        let bucket = self.config.bucket.clone();
        let read = tokio::task::spawn_blocking(move || -> anyhow::Result<Vec<(String, Option<Value>)>> {
            bucket
                .list(PREFIX)?
                .into_iter()
                .map(|key| {
                    let listing = bucket.read(&key)?.and_then(|(blob, _)| serde_json::from_slice(&blob).ok());
                    Ok((key, listing))
                })
                .collect()
        })
        .await??;
        self.follow(&read.iter().map(|(key, _)| key.clone()).collect()).await?;
        let mut wanted: BTreeMap<String, Listing> = BTreeMap::new();
        for (key, listing) in read {
            let Some(listing) = listing.and_then(|l| Listing::read(&key, &l)) else { continue };
            if wanted.get(&listing.name).is_none_or(|had| listing.rank() < had.rank()) {
                wanted.insert(listing.name.clone(), listing);
            }
        }
        for name in seen.keys().filter(|name| !wanted.contains_key(*name)).cloned().collect::<Vec<_>>() {
            if seen.remove(&name).is_some_and(|gone| gone.loaded) {
                self.unload(&name);
            }
        }
        // Every app's source is unpacked before any is built: an app imports others' code from beside its own.
        let changed: Vec<Listing> = wanted
            .into_values()
            .filter(|l| !seen.get(&l.name).is_some_and(|had| had.key == l.key && had.code == l.code))
            .collect();
        let mut unpacked = vec![];
        for listing in changed {
            match self.unpack_listed(&listing).await {
                Ok(root) => unpacked.push((listing, root)),
                Err(e) => {
                    eprintln!("{} deployed as {} wasn't loaded: {e:#}", listing.name, listing.code);
                    seen.insert(listing.name, Seen { key: listing.key, code: listing.code, loaded: false });
                }
            }
        }
        for (listing, root) in unpacked {
            let loaded = match self.load_listed(&listing, root).await {
                Ok(loaded) => loaded,
                Err(e) => {
                    eprintln!("{} deployed as {} wasn't loaded: {e:#}", listing.name, listing.code);
                    false
                }
            };
            seen.insert(listing.name, Seen { key: listing.key, code: listing.code, loaded });
        }
        Ok(())
    }

    /// Unpacks the source the bucket keeps of the app `listing` names.
    async fn unpack_listed(&self, listing: &Listing) -> anyhow::Result<std::path::PathBuf> {
        let (commit, generation) =
            listing.code.rsplit_once('.').ok_or_else(|| anyhow::anyhow!("its code isn't <commit>.<generation>"))?;
        let key = format!("{}/apps/{}/commits/{commit}/{generation}/source.zip", listing.owner, listing.name);
        let (bucket, work, name, code) =
            (self.config.bucket.clone(), self.config.work.clone(), listing.name.clone(), listing.code.clone());
        Ok(tokio::task::spawn_blocking(move || {
            let source =
                || bucket.read(&key)?.map(|(zip, _)| zip).ok_or_else(|| anyhow::anyhow!("{key} isn't in the bucket"));
            crate::apps::unpack(&work, &name, &code, source)
        })
        .await??)
    }

    /// Builds the app `listing` names from its unpacked source and loads it. False where it has no `v8/`.
    async fn load_listed(&self, listing: &Listing, root: std::path::PathBuf) -> anyhow::Result<bool> {
        let (tools, images, builds) = (self.config.tools.clone(), self.images(), self.config.work.join("builds"));
        let (name, code) = (listing.name.clone(), listing.code.clone());
        let built = tokio::task::spawn_blocking(move || {
            crate::apps::build_unpacked(&tools, &root, &code, &name, images.as_deref(), &builds)
        })
        .await??;
        let Some(built) = built else { return Ok(false) };
        self.load(built, listing.from.clone(), listing.trusted).await?;
        Ok(true)
    }

    /// Unloads each app deployed here whose listing is gone from `listed`, and loads each whose listing is back.
    async fn follow(&self, listed: &HashSet<String>) -> anyhow::Result<()> {
        for (name, kept) in self.deployed_here() {
            let here = listed.contains(kept["listing"].as_str().unwrap_or_default());
            let loaded = self.served(&name).is_some();
            if loaded && !here {
                self.unload(&name);
            } else if !loaded && here {
                self.load_deployed(&name, &kept).await?;
            }
        }
        Ok(())
    }

    /// Loads the app deployed here as `kept` says, built from its repo as it's kept in this server's work folder.
    pub(super) async fn load_deployed(&self, name: &str, kept: &Value) -> anyhow::Result<()> {
        let from = kept["from"].clone();
        let repo = self.source(from["source"].as_str().unwrap_or_default());
        let (commit, path) =
            (from["commit"].as_str().unwrap_or_default().to_string(), from["path"].as_str().unwrap_or("").to_string());
        let (name, builds, tools, images) =
            (name.to_string(), self.config.work.join("builds"), self.config.tools.clone(), self.images());
        let built: Built = {
            let name = name.clone();
            tokio::task::spawn_blocking(move || {
                crate::apps::build_from(&tools, &repo, &commit, &path, &name, images.as_deref(), &builds)
            })
            .await??
        };
        self.load(built, from, kept["trusted"] != false).await
    }
}

impl Listing {
    /// What the listing at `key` says, or none where it says no version (an app deployed here, or one that didn't finish).
    fn read(key: &str, listing: &Value) -> Option<Listing> {
        let (owner, name) = key.strip_prefix(PREFIX)?.rsplit_once('/')?;
        listing["generation"].as_u64()?;
        Some(Listing {
            key: key.to_string(),
            owner: owner.to_string(),
            name: name.to_string(),
            code: listing["code"].as_str()?.to_string(),
            from: listing["from"].clone(),
            trusted: listing["trusted"] != false,
        })
    }
}
