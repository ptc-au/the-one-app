//! A file as Chrome sends it to the bucket and fetches it back (a profile, a secret), as the servers' Chrome does
//! (`Chrome.Sealed`): sealed with AES-256-GCM under a key made for that one blob, a chunk of 1 MiB at a time. The blob is
//! a version byte, 1, then each chunk sealed with its tag after it: chunk `n` under the nonce `n`, and the last with
//! "last" as its associated data, so a blob cut short or put in another order doesn't open.

use std::io::{Read, Write};
use std::path::Path;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result, bail};
use base64::Engine;
use futures_util::StreamExt;
use serde_json::Value;

const CHUNK: usize = 1024 * 1024;
const TAG: usize = 16;

fn cipher(key: &str) -> Result<Aes256Gcm> {
    let key = base64::engine::general_purpose::STANDARD.decode(key).context("the key isn't base64")?;
    Aes256Gcm::new_from_slice(&key).ok().context("the key isn't AES-256's")
}

fn nonce(n: u64) -> Nonce<aes_gcm::aead::consts::U12> {
    let mut nonce = [0u8; 12];
    nonce[4..].copy_from_slice(&n.to_be_bytes());
    nonce.into()
}

fn aad(last: bool) -> &'static [u8] {
    if last { b"last" } else { b"" }
}

/// The request `link` says to make (`OneCore.Artifact.link/3`): its method, URL and headers.
fn request(link: &Value, length: Option<u64>) -> Result<reqwest::RequestBuilder> {
    let method = reqwest::Method::from_bytes(link["method"].as_str().context("the link has no method")?.as_bytes())?;
    let mut request = client::web()?.request(method, link["url"].as_str().context("the link has no url")?);
    for (name, value) in link["headers"].as_object().into_iter().flatten() {
        request = request.header(name.as_str(), value.as_str().unwrap_or_default());
    }
    if let Some(length) = length {
        request = request.header("content-length", length);
    }
    Ok(request.timeout(std::time::Duration::from_secs(600)))
}

/// Seals the file at `path` with `key` and sends it by `link`: its size in bytes.
pub async fn put(path: &Path, key: &str, link: &Value) -> Result<u64> {
    let cipher = cipher(key)?;
    let size = std::fs::metadata(path).with_context(|| format!("there's no {}", path.display()))?.len();
    let chunks = size.div_ceil(CHUNK as u64).max(1);
    let mut file = std::fs::File::open(path)?;
    let (sender, receiver) = tokio::sync::mpsc::channel::<std::io::Result<Vec<u8>>>(2);
    let sealing = tokio::task::spawn_blocking(move || -> Result<()> {
        let _ = sender.blocking_send(Ok(vec![1]));
        for n in 0..chunks {
            let mut plain = Vec::with_capacity(CHUNK);
            (&mut file).take(CHUNK as u64).read_to_end(&mut plain)?;
            let sealed = cipher
                .encrypt(&nonce(n), Payload { msg: &plain, aad: aad(n == chunks - 1) })
                .ok()
                .context("couldn't seal the file")?;
            if sender.blocking_send(Ok(sealed)).is_err() {
                break;
            }
        }
        Ok(())
    });
    let body = reqwest::Body::wrap_stream(tokio_stream(receiver));
    let response = request(link, Some(1 + size + chunks * TAG as u64))?.body(body).send().await?;
    sealing.await??;
    if !response.status().is_success() {
        bail!("The bucket didn't take the file ({})", response.status());
    }
    Ok(size)
}

fn tokio_stream(
    mut receiver: tokio::sync::mpsc::Receiver<std::io::Result<Vec<u8>>>,
) -> impl futures_util::Stream<Item = std::io::Result<Vec<u8>>> {
    futures_util::stream::poll_fn(move |context| receiver.poll_recv(context))
}

/// Fetches a blob `put` sent, by `link`, and opens it with `key` into the file at `path`: its size in bytes.
pub async fn get(link: &Value, key: &str, path: &Path) -> Result<u64> {
    let cipher = cipher(key)?;
    let response = request(link, None)?.send().await?;
    if !response.status().is_success() {
        bail!("The bucket didn't give the file ({})", response.status());
    }
    let mut to = std::fs::File::create(path)?;
    let mut stream = response.bytes_stream();
    let mut held: Vec<u8> = Vec::new();
    let mut version = false;
    let mut n = 0u64;
    let mut size = 0u64;
    // A chunk is opened once more follows it, so the last is known as the last.
    while let Some(bytes) = stream.next().await {
        held.extend_from_slice(&bytes?);
        if !version && !held.is_empty() {
            if held[0] != 1 {
                bail!("The file isn't one Chrome sealed");
            }
            held.remove(0);
            version = true;
        }
        while held.len() > CHUNK + TAG {
            let chunk: Vec<u8> = held.drain(..CHUNK + TAG).collect();
            let plain = cipher.decrypt(&nonce(n), Payload { msg: &chunk, aad: aad(false) }).ok().context("The file doesn't open with its key")?;
            to.write_all(&plain)?;
            size += plain.len() as u64;
            n += 1;
        }
    }
    if held.len() < TAG {
        bail!("The file is cut short");
    }
    let plain = cipher.decrypt(&nonce(n), Payload { msg: &held, aad: aad(true) }).ok().context("The file doesn't open with its key")?;
    to.write_all(&plain)?;
    Ok(size + plain.len() as u64)
}
