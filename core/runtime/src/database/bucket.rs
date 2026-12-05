//! The bucket (S3's API, as R2 and the local networks' store answer it) and the codecs a call wraps its blobs in.
use crate::database::lease::Codec;
use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use anyhow::{Context, Result, anyhow, bail};
use std::collections::BTreeMap;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteStatus {
    Ok,
    Exists,
}

/// Minimal object-store interface required by `DatabaseStorage` (`Database.Log`):
/// conditional write-if-absent, conditional update-if-match, unconditional write, read with ETag, list, remove.
pub trait BucketStore: Send + Sync {
    fn read(&self, key: &str) -> Result<Option<(Vec<u8>, String)>>;
    fn write_if_absent(&self, key: &str, data: &[u8]) -> Result<WriteStatus>;
    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> Result<WriteStatus>;
    fn write(&self, key: &str, data: &[u8]) -> Result<()>;
    fn list(&self, prefix: &str) -> Result<Vec<String>>;
    fn remove(&self, key: &str) -> Result<()>;

    /// Atomically updates `key` with `f(current_bytes) -> new_bytes` using conditional writes (for `log/floor`).
    fn update(&self, key: &str, f: &dyn Fn(Option<&[u8]>) -> Vec<u8>) -> Result<Vec<u8>> {
        loop {
            let current = self.read(key)?;
            let (cur_bytes, cur_etag) = match &current {
                Some((b, e)) => (Some(b.as_slice()), Some(e.as_str())),
                None => (None, None),
            };
            let next = f(cur_bytes);
            match self.write_if_match(key, &next, cur_etag)? {
                WriteStatus::Ok => return Ok(next),
                WriteStatus::Exists => continue,
            }
        }
    }
}

/// Per-call blob codec (`OneCore.Artifact` codec). Plain passes bytes through; Encrypted wraps each blob
/// with AES-256-GCM under the call's brought key (matching `keys.exs`).
pub trait BlobCodec: Send + Sync {
    fn descriptor(&self) -> Codec;
    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>>;
    fn open(&self, ciphertext: &[u8]) -> Result<Vec<u8>>;
}

#[derive(Clone, Debug, Default)]
pub struct PlainCodec;

impl BlobCodec for PlainCodec {
    fn descriptor(&self) -> Codec {
        Codec::Plain
    }
    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>> {
        Ok(plaintext.to_vec())
    }
    fn open(&self, ciphertext: &[u8]) -> Result<Vec<u8>> {
        Ok(ciphertext.to_vec())
    }
}

/// AES-256-GCM per-call encryption codec: `[version: 1u8][epoch: 8B BE][nonce: 12B][ciphertext+tag]`.
#[derive(Clone)]
pub struct AesGcmCodec {
    pub epoch: u64,
    pub key_id: u64,
    /// Current epoch key + any older epoch keys needed to decrypt older log entries/snapshots.
    pub keys: BTreeMap<u64, [u8; 32]>,
}

impl AesGcmCodec {
    pub fn new(epoch: u64, key_id: u64, key: [u8; 32]) -> Self {
        let mut keys = BTreeMap::new();
        keys.insert(epoch, key);
        Self { epoch, key_id, keys }
    }

    pub fn with_previous_key(mut self, epoch: u64, key: [u8; 32]) -> Self {
        self.keys.insert(epoch, key);
        self
    }
}

impl BlobCodec for AesGcmCodec {
    fn descriptor(&self) -> Codec {
        Codec::Encrypted { epoch: self.epoch, key_id: self.key_id }
    }

    fn seal(&self, plaintext: &[u8]) -> Result<Vec<u8>> {
        let key = self.keys.get(&self.epoch).ok_or_else(|| anyhow!("missing key for epoch {}", self.epoch))?;
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("aes key: {e}"))?;
        let mut nonce_bytes = [0u8; 12];
        getrandom::fill(&mut nonce_bytes).map_err(|e| anyhow!("random nonce: {e}"))?;
        let ct = cipher
            .encrypt(Nonce::from_slice(&nonce_bytes), plaintext)
            .map_err(|e| anyhow!("aes encrypt: {e}"))?;
        let mut out = Vec::with_capacity(1 + 8 + 12 + ct.len());
        out.push(1u8);
        out.extend_from_slice(&self.epoch.to_be_bytes());
        out.extend_from_slice(&nonce_bytes);
        out.extend_from_slice(&ct);
        Ok(out)
    }

    fn open(&self, ciphertext: &[u8]) -> Result<Vec<u8>> {
        if ciphertext.len() < 1 + 8 + 12 + 16 || ciphertext[0] != 1u8 {
            bail!("invalid encrypted blob header");
        }
        let epoch = u64::from_be_bytes(ciphertext[1..9].try_into().unwrap());
        let key = self.keys.get(&epoch).ok_or_else(|| anyhow!("missing key for epoch {epoch}"))?;
        let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("aes key: {e}"))?;
        let nonce = Nonce::from_slice(&ciphertext[9..21]);
        cipher.decrypt(nonce, &ciphertext[21..]).map_err(|e| anyhow!("aes decrypt: {e}"))
    }
}

/// S3/R2 bucket backend using `rusty-s3` + `ureq`.
pub struct S3Bucket {
    pub bucket: rusty_s3::Bucket,
    pub credentials: rusty_s3::Credentials,
    pub agent: ureq::Agent,
}

impl S3Bucket {
    pub fn new(address: &str, access_key_id: &str, secret_access_key: &str) -> Result<Self> {
        let url = url::Url::parse(address)?;
        let name = url.path().trim_matches('/').to_string();
        let mut endpoint = url.clone();
        endpoint.set_path("/");
        let bucket = rusty_s3::Bucket::new(endpoint, rusty_s3::UrlStyle::Path, name, "auto")?;
        let agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
        Ok(Self { bucket, credentials: rusty_s3::Credentials::new(access_key_id, secret_access_key), agent })
    }
}

impl BucketStore for S3Bucket {
    fn read(&self, key: &str) -> Result<Option<(Vec<u8>, String)>> {
        use rusty_s3::S3Action;
        let url = self.bucket.get_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let req = ureq::http::Request::get(url.as_str()).body(())?;
        let mut res = self.agent.run(req)?;
        match res.status().as_u16() {
            200 => {
                let etag = res
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_string();
                let bytes = res.body_mut().read_to_vec()?;
                Ok(Some((bytes, etag)))
            }
            404 => Ok(None),
            status => bail!("S3 GET {key} returned {status}"),
        }
    }

    fn write_if_absent(&self, key: &str, data: &[u8]) -> Result<WriteStatus> {
        use rusty_s3::S3Action;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let req = ureq::http::Request::put(url.as_str())
            .header("If-None-Match", "*")
            .body(data.to_vec())?;
        let res = self.agent.run(req)?;
        match res.status().as_u16() {
            200 => Ok(WriteStatus::Ok),
            412 => Ok(WriteStatus::Exists),
            status => bail!("S3 PUT (If-None-Match) {key} returned {status}"),
        }
    }

    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> Result<WriteStatus> {
        use rusty_s3::S3Action;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let mut builder = ureq::http::Request::put(url.as_str());
        builder = match etag {
            Some(tag) => builder.header("If-Match", tag),
            None => builder.header("If-None-Match", "*"),
        };
        let req = builder.body(data.to_vec())?;
        let res = self.agent.run(req)?;
        match res.status().as_u16() {
            200 => Ok(WriteStatus::Ok),
            412 => Ok(WriteStatus::Exists),
            status => bail!("S3 PUT (If-Match) {key} returned {status}"),
        }
    }

    fn write(&self, key: &str, data: &[u8]) -> Result<()> {
        use rusty_s3::S3Action;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let req = ureq::http::Request::put(url.as_str()).body(data.to_vec())?;
        let res = self.agent.run(req)?;
        match res.status().as_u16() {
            200 => Ok(()),
            status => bail!("S3 PUT {key} returned {status}"),
        }
    }

    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        use rusty_s3::S3Action;
        let mut keys = Vec::new();
        let mut token: Option<String> = None;
        loop {
            let mut action = self.bucket.list_objects_v2(Some(&self.credentials));
            action.with_prefix(prefix);
            if let Some(ref t) = token {
                action.with_continuation_token(t);
            }
            let url = action.sign(Duration::from_secs(60));
            let req = ureq::http::Request::get(url.as_str()).body(())?;
            let mut res = self.agent.run(req)?;
            if res.status().as_u16() != 200 {
                bail!("S3 ListObjectsV2 {prefix} returned {}", res.status().as_u16());
            }
            let xml = res.body_mut().read_to_string()?;
            let parsed = rusty_s3::actions::ListObjectsV2::parse_response(&xml).context("parse S3 list XML")?;
            for obj in parsed.contents {
                keys.push(obj.key);
            }
            if parsed.next_continuation_token.is_none() {
                break;
            }
            token = parsed.next_continuation_token;
        }
        keys.sort();
        Ok(keys)
    }

    fn remove(&self, key: &str) -> Result<()> {
        use rusty_s3::S3Action;
        let url = self.bucket.delete_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let req = ureq::http::Request::delete(url.as_str()).body(())?;
        let res = self.agent.run(req)?;
        match res.status().as_u16() {
            200 | 204 | 404 => Ok(()),
            status => bail!("S3 DELETE {key} returned {status}"),
        }
    }
}
