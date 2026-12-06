//! The apps the network has deployed, as its bucket says: `network/deployed/<owner>/<name>` lists each, and a listing
//! One Core wrote names the build that's live (`generation` and `code`, `<commit>.<generation>`), where it was
//! deployed from and whether it's trusted. The source it was deployed from is kept beside its builds as a zip
//! (`<owner>/apps/<name>/commits/<commit>/<generation>/source.zip`), so a server
//! builds the app from the bucket, whatever repo it came from, and a deploy or an update, which writes a listing, is
//! followed as it's listed. An app whose listing is gone is unloaded, as restoring it puts the listing back (Soft Delete).
//! A deploy through this server (`deploy`) writes the same, and the app's build beside its source (`build.zip`), so a
//! server only loads it. An app deployed before builds were kept is built by the first server that loads it, which keeps it.
use super::Server;
use crate::database::bucket::{BucketStore, List};
use futures::{stream, StreamExt};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// How often the listings are looked at, in seconds, as well as when a server that deployed or renamed says so
/// (`one/deployed`, `one/renamed`). Each look is one listing of the bucket, and a read of each blob whose etag changed.
pub const EVERY: u64 = 600;

/// How many apps are read from the bucket at once.
const TOGETHER: usize = 16;

const PREFIX: &str = "network/deployed/";

/// What an app was last loaded from: its listing and the build it names. One that couldn't be built, or has no
/// code (`code`) and so isn't the runtime's to serve, isn't tried again until its listing names another build, and says
/// `why` it doesn't run, which `apps` shows.
pub struct Seen {
    pub key: String,
    pub code: String,
    pub from: Value,
    pub why: Option<String>,
}

impl Seen {
    pub fn loaded(&self) -> bool {
        self.why.is_none()
    }
}

/// A listing One Core wrote.
#[derive(Clone)]
pub struct Listing {
    key: String,
    /// Whose it is: `users/<name>`, `groups/<name>` or `network`.
    owner: String,
    pub name: String,
    code: String,
    from: Value,
    trusted: bool,
}

impl Listing {
    fn seen(&self, why: Option<String>) -> Seen {
        Seen { key: self.key.clone(), code: self.code.clone(), from: self.from.clone(), why }
    }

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
    /// Where Images' code is, which an app imports as `images`: its folder among the apps listed (`apps::unpack`).
    pub(super) fn images(&self) -> Option<std::path::PathBuf> {
        images(&self.config.work)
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
        // An App Library another server changed is read again as it's next asked, as the listings are now.
        self.forget_libraries();
        let (bucket, mut known) = (self.config.bucket.clone(), std::mem::take(&mut *self.etags.lock().unwrap()));
        let (read, known) = tokio::task::spawn_blocking(move || read(&*bucket, &mut known).map(|read| (read, known))).await??;
        *self.etags.lock().unwrap() = known;
        let wanted = wanted(read);
        for name in seen.keys().filter(|name| !wanted.contains_key(*name)).cloned().collect::<Vec<_>>() {
            if seen.remove(&name).is_some_and(|gone| gone.loaded()) {
                self.unload(&name);
            }
        }
        // Every app's source is unpacked before any is built: an app imports others' code from beside its own.
        let changed: Vec<Listing> = wanted
            .into_values()
            .filter(|l| !seen.get(&l.name).is_some_and(|had| had.key == l.key && had.code == l.code))
            .collect();
        // Each app's reads from the bucket wait on its latency, so they're made together.
        let mut unpacked = vec![];
        let results: Vec<_> = stream::iter(changed)
            .map(|listing| async move {
                let root = self.unpack_listed(&listing).await;
                (listing, root)
            })
            .buffer_unordered(TOGETHER)
            .collect()
            .await;
        for (listing, root) in results {
            match root {
                Ok(root) => unpacked.push((listing, root)),
                Err(e) => {
                    eprintln!("{} deployed as {} wasn't loaded: {e:#}", listing.name, listing.code);
                    seen.insert(listing.name.clone(), listing.seen(Some(format!("{e:#}"))));
                }
            }
        }
        let results: Vec<_> = stream::iter(unpacked)
            .map(|(listing, root)| async move {
                let built = self.built_listed(&listing, root).await;
                (listing, built)
            })
            .buffer_unordered(TOGETHER)
            .collect()
            .await;
        for (listing, built) in results {
            let why = match built {
                Ok(built) => self.load(built, listing.from.clone(), listing.trusted, &listing.owner).await.err(),
                Err(e) => Some(e),
            }
            .map(|e| {
                eprintln!("{} deployed as {} wasn't loaded: {e:#}", listing.name, listing.code);
                format!("{e:#}")
            });
            seen.insert(listing.name.clone(), listing.seen(why));
        }
        self.told_apps();
        Ok(())
    }

    /// Unpacks the source the bucket keeps of the app `listing` names.
    async fn unpack_listed(&self, listing: &Listing) -> anyhow::Result<std::path::PathBuf> {
        let (bucket, work) = (self.config.bucket.clone(), self.config.work.clone());
        let listing = listing.clone();
        tokio::task::spawn_blocking(move || listing.unpack(&*bucket, &work)).await?
    }

    /// Unpacks every other app the bucket lists, as `listings` does before it builds any: a deployed app imports others'
    /// code from beside its own, which a server that hasn't looked at the listings since they changed hasn't there.
    pub(super) async fn unpack_listed_apps(&self, except: &str) {
        let (bucket, mut known) = (self.config.bucket.clone(), self.etags.lock().unwrap().clone());
        let read = tokio::task::spawn_blocking(move || read(&*bucket, &mut known)).await;
        let Ok(Ok(read)) = read else { return };
        for (name, listing) in wanted(read) {
            if name != except {
                if let Err(e) = self.unpack_listed(&listing).await {
                    eprintln!("{name} deployed as {} wasn't unpacked: {e:#}", listing.code);
                }
            }
        }
    }

    /// The app `listing` names, from its kept build. Fails where it has no code (`code`).
    async fn built_listed(&self, listing: &Listing, root: std::path::PathBuf) -> anyhow::Result<crate::apps::Built> {
        let (tools, images, builds) = (self.code().tools.clone(), self.images(), self.config.work.join("builds"));
        let (listing, bucket) = (listing.clone(), self.config.bucket.clone());
        let built =
            tokio::task::spawn_blocking(move || listing.built(&*bucket, &tools, &root, images.as_deref(), &builds))
                .await??;
        built.ok_or_else(|| anyhow::anyhow!("it has no server/index.ts, which is what this server runs"))
    }
}

/// Where everything of the build of `owner`'s app `name` named `code` (`<commit>.<generation>`) is kept, ending in `/`:
/// `source.zip`, what it was deployed from, and `build.zip`, the runtime's build of it (`Built::archive`).
pub fn kept(owner: &str, name: &str, code: &str) -> anyhow::Result<String> {
    let (commit, generation) = code.rsplit_once('.').ok_or_else(|| anyhow::anyhow!("its code isn't <commit>.<generation>"))?;
    Ok(format!("{owner}/apps/{name}/commits/{commit}/{generation}/"))
}

/// The build the bucket keeps at `key` (`build.zip`) of the app `name` at `code`, kept on disk under `builds` too: a
/// build never changes, so it's read from the bucket once, where a server restarting would read each again.
pub fn build_archive(
    bucket: &(impl BucketStore + ?Sized),
    builds: &std::path::Path,
    name: &str,
    code: &str,
    key: &str,
) -> anyhow::Result<Option<Vec<u8>>> {
    let file = builds.join(format!("{code}-{name}.zip"));
    if let Ok(archive) = std::fs::read(&file) {
        return Ok(Some(archive));
    }
    let Some((archive, _)) = bucket.read(key)? else { return Ok(None) };
    std::fs::create_dir_all(builds)?;
    let writing = file.with_extension("zip.writing");
    std::fs::write(&writing, &archive)?;
    std::fs::rename(&writing, &file)?;
    Ok(Some(archive))
}

/// Where Images' code is among the apps unpacked under `work`.
pub fn images(work: &std::path::Path) -> Option<std::path::PathBuf> {
    crate::apps::code(&work.join("apps/images"))
}

/// What was read of each listing, by key: its etag, as the bucket's listing gives it, and what it says.
pub type Etags = HashMap<String, (String, Option<Value>)>;

/// Every listing under `network/deployed/`, by key, with what it says (none where it isn't JSON). Only those whose
/// etag isn't what `known` has are read, and `known` is left with what's listed now.
pub fn read(bucket: &(impl BucketStore + ?Sized), known: &mut Etags) -> anyhow::Result<Vec<(String, Option<Value>)>> {
    let mut objects = vec![];
    let mut list = List { prefix: PREFIX.to_string(), ..List::default() };
    loop {
        let page = bucket.page(&list)?;
        objects.extend(page.objects);
        match page.cursor {
            Some(cursor) => list.cursor = Some(cursor),
            None => break,
        }
    }
    let mut now = Etags::new();
    for object in objects {
        let kept = known.remove(&object.key).filter(|(etag, _)| *etag == object.etag);
        let (etag, listing) = match kept {
            Some(kept) => kept,
            None => (object.etag, bucket.read(&object.key)?.and_then(|(blob, _)| serde_json::from_slice(&blob).ok())),
        };
        now.insert(object.key, (etag, listing));
    }
    *known = now;
    Ok(known.iter().map(|(key, (_, listing))| (key.clone(), listing.clone())).collect())
}

/// The apps the listings in `read` name, by app name.
pub fn wanted(read: Vec<(String, Option<Value>)>) -> BTreeMap<String, Listing> {
    let mut wanted: BTreeMap<String, Listing> = BTreeMap::new();
    for (key, listing) in read {
        let Some(listing) = listing.and_then(|l| Listing::read(&key, &l)) else { continue };
        if super::tools::owns_namespace(&listing.name) {
            continue;
        }
        if wanted.get(&listing.name).is_none_or(|had| listing.rank() < had.rank()) {
            wanted.insert(listing.name.clone(), listing);
        }
    }
    wanted
}

impl Listing {
    /// Unpacks the source the bucket keeps of the app this names, under `work`.
    pub fn unpack(&self, bucket: &(impl BucketStore + ?Sized), work: &std::path::Path) -> anyhow::Result<std::path::PathBuf> {
        let key = format!("{}source.zip", kept(&self.owner, &self.name, &self.code)?);
        let source = || {
                    bucket.read(&key)?.map(|(zip, _)| zip).ok_or_else(|| anyhow::anyhow!("{key} isn't in the bucket"))
        };
        crate::apps::unpack(work, &self.name, &self.code, source)
    }

    /// The app's build the bucket keeps, its source being unpacked at `root`; where none is kept, as of an app
    /// deployed before builds were, it's built into `builds` and kept. None where it has no code (`code`).
    pub fn built(
        &self,
        bucket: &(impl BucketStore + ?Sized),
        tools: &crate::apps::Tools,
        root: &std::path::Path,
        images: Option<&std::path::Path>,
        builds: &std::path::Path,
    ) -> anyhow::Result<Option<crate::apps::Built>> {
        let Some(folder) = crate::apps::code(root) else { return Ok(None) };
        let key = format!("{}build.zip", kept(&self.owner, &self.name, &self.code)?);
        if let Some(archive) = build_archive(bucket, builds, &self.name, &self.code, &key)? {
            return crate::apps::Built::open(&self.name, &self.code, &archive, folder).map(Some);
        }
        let built = crate::apps::build_unpacked(tools, root, &self.code, &self.name, images, builds)?;
        if let Some(built) = &built {
            // Every server builds it the same, so where another kept it first, theirs is as good.
            bucket.write_if_absent(&key, &built.archive()?)?;
        }
        Ok(built)
    }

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
