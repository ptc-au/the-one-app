//! Downloading a build the platform published, as a device's `one` takes its updates and a server takes its code
//! (`core/runtime/src/serve/code.rs`): checked it's the platform's by its signature, then its size and SHA-256.
use anyhow::{Context, Result, bail, ensure};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncWriteExt;

/// The public half of the key the platform signs each build it publishes with, BUILD_SIGNING_KEY in `tooling/release`
/// (`BUILD_SIGNING_KEY` in `.env.schema`).
pub const KEY: &str = "3fd5f3516020dafc3690044ac56dceef578b1f162b72ec4687af2d764192d2f2";

/// Downloads the build of `name` the network gives, `build`, by its link into `file`, once it's checked it's the
/// platform's, and checks it's the size and SHA-256 it said. A download that fails, or stalls (`STALLED`), is tried
/// again soon, waiting twice as long each time, as curl's `--retry` does: a home router's NAT, or GitHub, now and then
/// drops a connection, or leaves it open with nothing coming. On 22 Nov a Mac just back online waited 18 minutes on
/// one that had stalled, until the connection was reset, and its try 2 s later downloaded it. A link refused (4xx) is
/// never tried again, as curl doesn't: a link read before a sleep is gone once the release has moved on (a Surface back
/// from Modern Standby on 25 Nov 2026 spent a minute on a 404 before it read the newer list).
pub async fn fetch(name: &str, build: &Value, file: &Path) -> Result<()> {
    signed(name, build)?;
    for wait in [2, 4, 8, 16, 32, 60] {
        match download_to(build, file).await {
            Err(error) if !refused(&error) => {
                eprintln!("The build {} didn't download ({error:#}); trying again in {wait} s", build["build"]);
                tokio::time::sleep(Duration::from_secs(wait)).await;
            }
            done => return done,
        }
    }
    download_to(build, file).await
}

/// Whether a download failed as its link was refused (4xx), which trying again doesn't change.
fn refused(error: &anyhow::Error) -> bool {
    error.downcast_ref::<reqwest::Error>().and_then(reqwest::Error::status).is_some_and(|status| status.is_client_error())
}

/// How long a download may go with nothing arriving before it's taken as failed: a connection can stay open with
/// nothing coming, and nothing else ends it.
const STALLED: Duration = Duration::from_secs(30);

/// Downloads `build` by its link into `file`, and checks it's the size and SHA-256 it said, or it's removed and no build.
pub async fn download_to(build: &Value, file: &Path) -> Result<()> {
    let link = &build["link"];
    let method = reqwest::Method::from_bytes(link["method"].as_str().unwrap_or("GET").as_bytes())?;
    let mut request = crate::web()?.request(method, link["url"].as_str().context("a build has a link")?);
    for (name, value) in link["headers"].as_object().into_iter().flatten() {
        request = request.header(name, value.as_str().unwrap_or_default());
    }
    let stalled = || format!("nothing arrived for {} s", STALLED.as_secs());
    let mut response = tokio::time::timeout(STALLED, request.send()).await.map_err(|_| anyhow::anyhow!(stalled()))??.error_for_status()?;
    let mut out = tokio::fs::File::create(file).await?;
    let (mut hash, mut size) = (Sha256::new(), 0);
    while let Some(part) = tokio::time::timeout(STALLED, response.chunk()).await.map_err(|_| anyhow::anyhow!(stalled()))?? {
        hash.update(&part);
        size += part.len() as u64;
        out.write_all(&part).await?;
    }
    out.flush().await?;
    // A network's installer says no SHA-256: its app's Apple signature is checked instead (`bundled`).
    let hashed = data_encoding::HEXLOWER.encode(&hash.finalize());
    if build["sha256"].as_str().is_some_and(|said| said != hashed) || build["size"] != size {
        std::fs::remove_file(file)?;
        bail!("The download of the build {} didn't match the feed: it isn't the size and SHA-256 the feed gives.", build["build"].as_str().unwrap_or_default());
    }
    Ok(())
}

/// Checks the network's `build` of `name` (`one/linux-x86_64`, `server-code`) is the platform's: its Ed25519 signature
/// of its name, build and SHA-256, checked with the public half built in here, `KEY`, as Tauri's updater and Sparkle
/// check theirs. So whoever publishes to the network, its owner too, can give this no program but the platform's, nor
/// one in another's place, and as each says its build, an older one is told by it.
pub fn signed(name: &str, build: &Value) -> Result<()> {
    let which = build["build"].as_str().context("a build says which it is")?;
    let said = format!("{name} {which} {}", build["sha256"].as_str().context("a build says its SHA-256")?);
    let signature = build["signature"].as_str().with_context(|| format!("The build {which} of {name} isn't signed."))?;
    let signature = data_encoding::BASE64.decode(signature.as_bytes()).ok().and_then(|sig| Signature::from_slice(&sig).ok());
    let key = data_encoding::HEXLOWER.decode(KEY.as_bytes()).ok().and_then(|key| VerifyingKey::try_from(key.as_slice()).ok());
    let signed = signature.is_some_and(|sig| key.expect("KEY is a public key").verify_strict(said.as_bytes(), &sig).is_ok());
    ensure!(signed, "The build {which} of {name} isn't signed by the platform.");
    Ok(())
}
