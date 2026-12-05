//! Code by content: each file of an app stored once by its SHA-256 in a bucket (a folder stands in for one here), and
//! a version of the app as a manifest of its files' hashes, signed with Ed25519 by whoever publishes it. A device
//! fetches only the files it doesn't have. V8's code cache for each file is kept beside it, by the file's hash and the
//! V8 flags it was made with (JIT or jitless), so a module is parsed once on a machine, or never where one is shipped.
use crate::modules::{CodeCache, Hash, hex, sha256};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

/// A version of an app: its files by path, each by the hash of its bytes, and which one it starts from.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    pub app: String,
    pub entry: String,
    pub files: BTreeMap<String, String>,
}

/// A manifest and who signed it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Signed {
    pub manifest: Manifest,
    pub key: String,
    pub signature: String,
}

fn unhex(s: &str) -> anyhow::Result<Vec<u8>> {
    (0..s.len())
        .step_by(2)
        .map(|i| Ok(u8::from_str_radix(s.get(i..i + 2).ok_or_else(|| anyhow::anyhow!("odd hex"))?, 16)?))
        .collect()
}

impl Manifest {
    fn bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("a manifest is JSON")
    }

    pub fn sign(self, key: &SigningKey) -> Signed {
        let signature = key.sign(&self.bytes());
        Signed {
            manifest: self,
            key: hex(&key.verifying_key().to_bytes()),
            signature: signature.to_bytes().iter().map(|b| format!("{b:02x}")).collect(),
        }
    }
}

impl Signed {
    /// The manifest, if one of `trusted` signed it.
    pub fn verify(&self, trusted: &[VerifyingKey]) -> anyhow::Result<&Manifest> {
        let key: [u8; 32] = unhex(&self.key)?.try_into().map_err(|_| anyhow::anyhow!("a key is 32 bytes"))?;
        let key = VerifyingKey::from_bytes(&key)?;
        anyhow::ensure!(trusted.contains(&key), "{} isn't a trusted publisher", self.key);
        let signature: [u8; 64] =
            unhex(&self.signature)?.try_into().map_err(|_| anyhow::anyhow!("a signature is 64 bytes"))?;
        key.verify(&self.manifest.bytes(), &Signature::from_bytes(&signature))?;
        Ok(&self.manifest)
    }
}

/// Files by hash, in a folder.
#[derive(Clone)]
pub struct Store {
    pub dir: PathBuf,
}

impl Store {
    pub fn new(dir: impl Into<PathBuf>) -> anyhow::Result<Self> {
        let dir = dir.into();
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir })
    }

    pub fn put(&self, bytes: &[u8]) -> anyhow::Result<String> {
        let h = hex(&sha256(bytes));
        let path = self.dir.join(&h);
        if !path.exists() {
            let tmp = self.dir.join(format!("{h}.tmp"));
            std::fs::write(&tmp, bytes)?;
            std::fs::rename(tmp, path)?;
        }
        Ok(h)
    }

    pub fn has(&self, hash: &str) -> bool {
        self.dir.join(hash).exists()
    }

    /// A file's bytes, checked against its hash.
    pub fn get(&self, hash: &str) -> anyhow::Result<Vec<u8>> {
        let bytes = std::fs::read(self.dir.join(hash))?;
        anyhow::ensure!(hex(&sha256(&bytes)) == hash, "{hash} doesn't hold what it's named for");
        Ok(bytes)
    }

    /// Publishes an app's files from a folder: each stored by hash, and the manifest that lists them.
    pub fn publish(&self, app: &str, dir: &std::path::Path, entry: &str) -> anyhow::Result<Manifest> {
        let mut files = BTreeMap::new();
        for e in walk(dir)? {
            let rel = e.strip_prefix(dir)?.to_string_lossy().replace('\\', "/");
            files.insert(rel, self.put(&std::fs::read(&e)?)?);
        }
        Ok(Manifest { app: app.into(), entry: entry.into(), files })
    }

    /// Copies from `from` the files of `manifest` this store doesn't have, and how many bytes that was.
    pub fn fetch(&self, from: &Store, manifest: &Manifest) -> anyhow::Result<(usize, usize)> {
        let (mut files, mut bytes) = (0, 0);
        for hash in manifest.files.values() {
            if !self.has(hash) {
                let b = from.get(hash)?;
                bytes += b.len();
                files += 1;
                self.put(&b)?;
            }
        }
        Ok((files, bytes))
    }

    /// A manifest's files, by path.
    pub fn files(&self, manifest: &Manifest) -> anyhow::Result<BTreeMap<String, Vec<u8>>> {
        manifest.files.iter().map(|(p, h)| Ok((p.clone(), self.get(h)?))).collect()
    }
}

fn walk(dir: &std::path::Path) -> anyhow::Result<Vec<PathBuf>> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir)? {
        let p = e?.path();
        if p.is_dir() {
            out.extend(walk(&p)?);
        } else {
            out.push(p);
        }
    }
    out.sort();
    Ok(out)
}

/// V8 code caches in a folder, by a file's hash and the flags V8 runs with.
pub struct DiskCache {
    pub dir: PathBuf,
    pub flags: String,
}

impl CodeCache for DiskCache {
    fn get(&self, source: &Hash) -> Option<Vec<u8>> {
        std::fs::read(self.dir.join(format!("{}.{}", hex(source), self.flags))).ok()
    }

    fn put(&self, source: &Hash, cache: &[u8]) {
        let _ = std::fs::create_dir_all(&self.dir);
        let _ = std::fs::write(self.dir.join(format!("{}.{}", hex(source), self.flags)), cache);
    }
}
