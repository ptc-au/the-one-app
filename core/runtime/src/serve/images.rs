//! Keeping an app's container image in the network's bucket as the app is loaded (`listings`), where the Cloudflare
//! server takes it from (`bindings/container.rs`: `containers/built/<hash>`, and the edge's deploy copies
//! `containers/<id>.tar` into the account's registry, which is the only registry a Cloudflare Container runs an image
//! from, each by its digest: https://developers.cloudflare.com/containers/guides/image-management/). The image is the
//! one the app's `published.json` names for the files of its folder (`tooling/publish-images`): downloaded, checked by its
//! SHA-256, and read for its image ID and the port it EXPOSEs. One already kept for those files is left as it is. A server
//! that builds an image itself with Podman (`bindings/container.rs`) doesn't need it kept, so an image with no
//! `published.json` isn't, and doesn't run on the Cloudflare server.
use super::Server;
use crate::database::bucket::BucketStore;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// What `published.json` names for the files of a folder with a `Dockerfile`.
struct Published {
    hash: String,
    url: String,
    sha256: String,
}

/// An image kept, by what built it, its ID and its port.
struct Kept {
    hash: String,
    id: String,
    port: Value,
}

/// Each folder of `code`'s `server/` with a `Dockerfile` and a `published.json`.
fn published(code: &Path) -> Result<Vec<Published>, String> {
    let mut found = vec![];
    let mut todo: Vec<PathBuf> = vec![code.join("server")];
    while let Some(dir) = todo.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                todo.push(path);
            } else if path.file_name().is_some_and(|n| n == "Dockerfile") {
                let Ok(json) = std::fs::read(dir.join("published.json")) else { continue };
                let said: Value = serde_json::from_slice(&json).map_err(|e| format!("{}/published.json: {e}", dir.display()))?;
                let field = |name: &str| said[name].as_str().map(String::from);
                let (Some(hash), Some(url), Some(sha256)) = (field("hash"), field("url"), field("sha256")) else {
                    return Err(format!("{}/published.json has no hash, url and sha256", dir.display()));
                };
                found.push(Published { hash, url, sha256 });
            }
        }
    }
    Ok(found)
}

/// An OCI archive's image ID (its config's digest, as Podman gives it) and the port its config EXPOSEs, none for a
/// program that talks over its standard input and output.
fn described(archive: &[u8]) -> Result<(String, Value), String> {
    let mut small: HashMap<String, Vec<u8>> = HashMap::new();
    for entry in tar::Archive::new(archive).entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?.to_string_lossy().trim_start_matches("./").to_string();
        if (path == "index.json" || path.starts_with("blobs/sha256/")) && entry.size() < 1 << 20 {
            let mut bytes = vec![];
            entry.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
            small.insert(path, bytes);
        }
    }
    let json = |path: String| -> Result<Value, String> {
        serde_json::from_slice(small.get(&path).ok_or(format!("its archive has no {path}"))?).map_err(|e| e.to_string())
    };
    let blob = |digest: &Value| json(format!("blobs/sha256/{}", digest.as_str().unwrap_or_default().trim_start_matches("sha256:")));
    let manifest = blob(&json("index.json".into())?["manifests"][0]["digest"])?;
    let config = &manifest["config"]["digest"];
    let ports: Vec<u16> = blob(config)?["config"]["ExposedPorts"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(port, _)| port.split('/').next()?.parse().ok())
        .collect();
    let port = match ports[..] {
        [] => Value::Null,
        [one] => json!(one),
        _ => return Err(format!("its Dockerfile EXPOSEs {ports:?}: it needs one port, which its program listens on, or none")),
    };
    Ok((config.as_str().unwrap_or_default().trim_start_matches("sha256:").to_string(), port))
}

impl Server {
    /// Keeps the image of each folder of the app's `code` that has one published and isn't kept yet, then says so
    /// to the network's updater (`images`), which has the edge deploy again for the Cloudflare server to take it.
    /// Whether it kept one.
    /// What names an image as built (`containers/built/<hash>`) is written last, so a deploy that fails to say so
    /// keeps the image again.
    pub(super) async fn keep_images(&self, code: &Path) -> Result<bool, String> {
        let (bucket, code) = (self.config.bucket.clone(), code.to_path_buf());
        let kept = tokio::task::spawn_blocking(move || -> Result<Vec<Kept>, String> {
            let mut kept = vec![];
            for Published { hash, url, sha256 } in published(&code)? {
                // Kept once its record and its archive are both there: a sweep that ran as another server kept it can
                // have removed the archive the record names.
                if let Some((record, _)) = bucket.read(&format!("containers/built/{hash}")).map_err(|e| e.to_string())? {
                    let id = serde_json::from_slice::<Value>(&record).ok().and_then(|r| r["id"].as_str().map(String::from));
                    if id.is_some_and(|id| bucket.list(&format!("containers/{id}.tar")).is_ok_and(|keys| !keys.is_empty())) {
                        continue;
                    }
                }
                // A deadline of our own: a stalled download would hold every deploy.
                let agent: ureq::Agent = ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(900))).build().into();
                let archive = agent
                    .get(&url)
                    .call()
                    .and_then(|r| r.into_body().with_config().limit(u64::MAX).read_to_vec())
                    .map_err(|e| format!("its image couldn't be downloaded from {url}: {e}"))?;
                let found = hex::encode(Sha256::digest(&archive));
                if found != sha256 {
                    return Err(format!("the image {url} isn't the one its published.json names: its SHA-256 is {found}"));
                }
                let (id, port) = described(&archive)?;
                bucket.write(&format!("containers/{id}.tar"), &archive).map_err(|e| e.to_string())?;
                kept.push(Kept { hash, id, port });
            }
            Ok(kept)
        })
        .await
        .map_err(|e| e.to_string())??;
        if kept.is_empty() {
            return Ok(false);
        }
        // A network with no edge has no Cloudflare server to take it.
        if self.config.address.is_some() {
            let (status, _, said) = self.edge_request("/relay/update", &[], Some(json!({ "images": true }).to_string())).await?;
            if status != 200 {
                return Err(format!("The network's updater wasn't told of the new image: the edge said {status}: {said}"));
            }
        }
        let bucket = self.config.bucket.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            for Kept { hash, id, port } in kept {
                bucket
                    .write(&format!("containers/built/{hash}"), json!({ "id": id, "port": port }).to_string().as_bytes())
                    .map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;
        Ok(true)
    }
}

/// The hashes `published.json` files name in an app's `source.zip`.
fn published_in(source: &[u8]) -> Result<BTreeSet<String>, String> {
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(source)).map_err(|e| e.to_string())?;
    let mut hashes = BTreeSet::new();
    for i in 0..zip.len() {
        let mut file = zip.by_index(i).map_err(|e| e.to_string())?;
        let name = file.name().map_err(|e| e.to_string())?.into_owned();
        if name.rsplit('/').next() == Some("published.json") {
            let mut json = vec![];
            file.read_to_end(&mut json).map_err(|e| e.to_string())?;
            let said: Value = serde_json::from_slice(&json).map_err(|e| format!("{name}: {e}"))?;
            hashes.extend(said["hash"].as_str().map(String::from));
        }
    }
    Ok(hashes)
}

impl Server {
    /// Removes what the bucket keeps of the container images `subject`'s app `name` was published as at `earlier` (its
    /// code before the one just listed) and no listed app is published as now (`sweep::unused`). Nothing else goes: an
    /// image another server has kept for a deploy it hasn't listed yet is in no earlier code. A listing that can't be
    /// read stops it, as what's used isn't known then. Another server that deploys another app published as the same
    /// image as this one's earlier code, at this moment, can find it gone: its container says so on its first start
    /// (`containers/built/<hash>` is absent) and a deploy again puts it back.
    pub(super) async fn sweep_images(&self, subject: &str, name: &str, earlier: &str) -> Result<(), String> {
        let (bucket, mut known) = (self.config.bucket.clone(), self.etags.lock().unwrap().clone());
        let before = format!("{}source.zip", super::listed::kept(subject, name, earlier).map_err(|e| e.to_string())?);
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let (zip, _) = bucket.read(&before).map_err(|e| e.to_string())?.ok_or(format!("{before} isn't in the bucket"))?;
            let earlier = published_in(&zip).map_err(|e| format!("{before}: {e}"))?;
            if earlier.is_empty() {
                return Ok(());
            }
            let mut used = BTreeSet::new();
            for (key, listing) in super::listed::read(&*bucket, &mut known).map_err(|e| e.to_string())? {
                let Some((owner, name)) = key.strip_prefix("network/deployed/").and_then(|k| k.rsplit_once('/')) else { continue };
                let Some(code) = listing.as_ref().and_then(|l| l["code"].as_str().filter(|_| l["generation"].is_u64())) else { continue };
                let source = format!("{}source.zip", super::listed::kept(owner, name, code).map_err(|e| e.to_string())?);
                let (zip, _) = bucket.read(&source).map_err(|e| e.to_string())?.ok_or(format!("{source} isn't in the bucket"))?;
                used.extend(published_in(&zip).map_err(|e| format!("{source}: {e}"))?);
            }
            let mut built = BTreeMap::new();
            for key in bucket.list("containers/built/").map_err(|e| e.to_string())? {
                if let Some((json, _)) = bucket.read(&key).map_err(|e| e.to_string())? {
                    let id = serde_json::from_slice::<Value>(&json).map_err(|e| format!("{key}: {e}"))?["id"].as_str().map(String::from);
                    built.extend(id.map(|id| (key["containers/built/".len()..].to_string(), id)));
                }
            }
            let gone = super::sweep::unused(&earlier, &built, &used);
            // A record goes before its archive, so one that stays never names an archive that's gone.
            for hash in &gone.built {
                bucket.remove(&format!("containers/built/{hash}")).map_err(|e| e.to_string())?;
            }
            for id in &gone.archives {
                bucket.remove(&format!("containers/{id}.tar")).map_err(|e| e.to_string())?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}
