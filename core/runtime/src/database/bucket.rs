//! The bucket (S3's API, as R2 and the local networks' store answer it) and the codecs a call wraps its blobs in.
use anyhow::{Context, Result, bail};
use encryption_client::cipher;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteStatus {
    Ok,
    Exists,
}

/// What a page of a listing asks for: ListObjectsV2's `prefix`, `start-after`, `continuation-token`, `max-keys` and
/// `delimiter`.
#[derive(Clone, Debug, Default)]
pub struct List {
    pub prefix: String,
    pub start_after: Option<String>,
    pub cursor: Option<String>,
    pub limit: Option<usize>,
    pub delimiter: Option<String>,
}

/// An object as a listing gives it.
#[derive(Clone, Debug)]
pub struct Listed {
    pub key: String,
    pub etag: String,
    pub size: u64,
}

/// A page of a listing: its objects, the prefixes up to the delimiter (as folders), and the cursor of the next page
/// where there's more.
#[derive(Clone, Debug, Default)]
pub struct Page {
    pub objects: Vec<Listed>,
    pub prefixes: Vec<String>,
    pub cursor: Option<String>,
}

/// Minimal object-store interface required by `DatabaseStorage` (`Database.Log`):
/// conditional write-if-absent, conditional update-if-match, unconditional write, read with ETag, list, remove.
pub trait BucketStore: Send + Sync {
    fn read(&self, key: &str) -> Result<Option<(Vec<u8>, String)>>;
    fn write_if_absent(&self, key: &str, data: &[u8]) -> Result<WriteStatus>;
    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> Result<WriteStatus>;
    fn write(&self, key: &str, data: &[u8]) -> Result<()>;
    /// A page of the keys under `prefix`, as S3's ListObjectsV2 gives one.
    fn page(&self, list: &List) -> Result<Page>;
    fn remove(&self, key: &str) -> Result<()>;

    /// Every key under `prefix`, in order.
    fn list(&self, prefix: &str) -> Result<Vec<String>> {
        let mut keys = Vec::new();
        let mut list = List { prefix: prefix.to_string(), ..List::default() };
        loop {
            let page = self.page(&list)?;
            keys.extend(page.objects.into_iter().map(|o| o.key));
            match page.cursor {
                Some(cursor) => list.cursor = Some(cursor),
                None => return Ok(keys),
            }
        }
    }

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

/// What a call's blobs pass through on their way in and out of the bucket: nothing, or
/// the encryption of the artifact whose keys the call brings (`Encryption.Codec`), with the network's own cipher.
#[derive(Clone)]
pub enum Codec {
    Plain,
    /// Its keys for every epoch up to the newest, which it encrypts with. Where its owner was renamed after the
    /// keys were made, a blob's name is authenticated as it was then: `keyed` in place of the owner's `prefix` now.
    Encrypted {
        keys: Arc<Vec<cipher::Key>>,
        prefix: String,
        keyed: String,
    },
}

impl Codec {
    /// Whether a database open under this codec runs a call that brings `other`: any of the same artifact's keys,
    /// whichever epoch or copy, but not plain for encrypted (`Rules.keys/2`).
    pub fn runs(&self, other: &Codec) -> bool {
        std::mem::discriminant(self) == std::mem::discriminant(other)
    }

    /// The blob `name` (its whole key in the bucket) as it's kept there.
    pub fn seal(&self, name: &str, data: &[u8]) -> Result<Vec<u8>> {
        match self {
            Self::Plain => Ok(data.to_vec()),
            Self::Encrypted { keys, .. } => cipher::encrypt(keys, &self.keyed(name), data),
        }
    }

    /// The blob `name` as it was before `seal`.
    pub fn open(&self, name: &str, blob: &[u8]) -> Result<Vec<u8>> {
        match self {
            Self::Plain => Ok(blob.to_vec()),
            Self::Encrypted { keys, .. } => cipher::decrypt(keys, &self.keyed(name), blob),
        }
    }

    fn keyed(&self, name: &str) -> String {
        match self {
            Self::Encrypted { prefix, keyed, .. } if prefix != keyed => match name.strip_prefix(prefix.as_str()) {
                Some(rest) => format!("{keyed}{rest}"),
                None => name.to_string(),
            },
            _ => name.to_string(),
        }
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
        // Its ETag is the one a conditional write compares, which only the object as it's stored carries: Cloudflare
        // compresses a type it compresses (JSON) for a client that accepts gzip, as ureq does, and makes its ETag weak,
        // which no If-Match matches, so updating an object written as JSON tried again forever (PTC, 6 Dec).
        let req = ureq::http::Request::get(url.as_str()).header("Accept-Encoding", "identity").body(())?;
        let mut res = self.agent.run(req)?;
        match res.status().as_u16() {
            200 => {
                let etag = res.headers().get("etag").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
                // A database's snapshot is often more than ureq's 10 MB default limit.
                let bytes = res.body_mut().with_config().limit(u64::MAX).read_to_vec()?;
                Ok(Some((bytes, etag)))
            }
            404 => Ok(None),
            status => bail!("S3 GET {key} returned {status}"),
        }
    }

    fn write_if_absent(&self, key: &str, data: &[u8]) -> Result<WriteStatus> {
        use rusty_s3::S3Action;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(Duration::from_secs(60));
        let req = ureq::http::Request::put(url.as_str()).header("If-None-Match", "*").body(data.to_vec())?;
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

    fn page(&self, list: &List) -> Result<Page> {
        use rusty_s3::S3Action;
        let mut action = self.bucket.list_objects_v2(Some(&self.credentials));
        action.with_prefix(list.prefix.as_str());
        if let Some(after) = &list.start_after {
            action.with_start_after(after.as_str());
        }
        if let Some(cursor) = &list.cursor {
            action.with_continuation_token(cursor.as_str());
        }
        if let Some(limit) = list.limit {
            action.with_max_keys(limit);
        }
        if let Some(delimiter) = &list.delimiter {
            action.with_delimiter(delimiter.as_str());
        }
        let url = action.sign(Duration::from_secs(60));
        let req = ureq::http::Request::get(url.as_str()).body(())?;
        let mut res = self.agent.run(req)?;
        if res.status().as_u16() != 200 {
            bail!("S3 ListObjectsV2 {} returned {}", list.prefix, res.status().as_u16());
        }
        let xml = res.body_mut().read_to_string()?;
        let parsed = rusty_s3::actions::ListObjectsV2::parse_response(&xml).context("parse S3 list XML")?;
        Ok(Page {
            objects: parsed
                .contents
                .into_iter()
                .map(|o| Listed {
                    key: o.key,
                    etag: o.etag.unwrap_or_default().trim_matches('"').to_string(),
                    size: o.size.unwrap_or_default(),
                })
                .collect(),
            prefixes: parsed.common_prefixes.into_iter().map(|p| p.prefix).collect(),
            cursor: parsed.next_continuation_token,
        })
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
