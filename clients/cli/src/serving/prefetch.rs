//! What the server's start reads of its bucket, asked as its runtime boots: the server keeps the asks of the presigner
//! its last start made, in its home's `prefetch`, and this asks them again as it starts the server, telling it each
//! answer on its input as it comes (`Told::Prefetching`, `Told::Prefetched`), so it's there when the server asks, as
//! Windows' Prefetcher reads what a program's start read last time. The server takes each once, as it starts, and only
//! from this, its own input, so what it's told was what the bucket said after it was started (`OneCore.Bucket.Prefetch`).

use std::collections::BTreeMap;
use std::os::fd::AsFd;

use client::serve::{Prefetched, PrefetchedResponse};
use data_encoding::{BASE64, BASE64URL_NOPAD};
use tokio::sync::{Semaphore, mpsc};

use super::*;

/// As many asks at once as the server makes (`@at_once` in `OneCore.Bucket.S3`): an uplink at home that's sent
/// hundreds at once stalls every one of them.
const AT_ONCE: usize = 16;

/// What the presigner has to answer an ask in, as the server gives it (`@reads_within`): one it hasn't is left for the
/// server to ask itself.
const READS_WITHIN: Duration = Duration::from_secs(5);

/// The asks the server's last start made, kept in `home`: none where it kept none, as a build from before kept none.
pub(super) fn asks(home: &Path) -> Vec<String> {
    fs::read(home.join("prefetch")).ok().and_then(|asks| serde_json::from_slice(&asks).ok()).unwrap_or_default()
}

/// Asks the presigner at `address` each of `asks` as `server`, whose key is kept in `home` and which is for `who`,
/// and tells it each answer on its input, starting with what it asks. It's told every one, an answer or none, once.
pub(super) fn start(server: &Child, home: &Path, address: &str, who: &str, asks: Vec<String>) -> Result<()> {
    let key = client::key(&home.join("key"))?;
    // The server's own token: the list of servers it's on (`OneCore.Edge.token/0`).
    let token = BASE64URL_NOPAD.encode(json!({"list": format!("{who}/")}).to_string().as_bytes());
    let network = client::Network { address: address.to_owned(), token };
    let url = format!("{}/presigner/read", address.trim_end_matches('/'));
    // Its input stays the program's to tell it what else it's told, which it's told only once it has started.
    let input = server.stdin.as_ref().context("the server's input")?.as_fd().try_clone_to_owned()?;
    let mut input = tokio::fs::File::from_std(fs::File::from(input));
    let web = client::web()?;
    let (answered, mut answers) = mpsc::unbounded_channel();
    let at_once = Arc::new(Semaphore::new(AT_ONCE));
    let first = Told::Prefetching { prefetching: asks.clone() };
    for ask in asks {
        let signed = network.signed(&key, "/presigner/read", &ask)?;
        let (url, web, answered, at_once) = (url.clone(), web.clone(), answered.clone(), at_once.clone());
        tokio::spawn(async move {
            let _turn = at_once.acquire().await;
            let response = asked(&web, &url, signed, &ask).await.ok().flatten();
            let _ = answered.send(Told::Prefetched { prefetched: Prefetched { ask, response } });
        });
    }
    drop(answered);
    tokio::spawn(async move {
        let _ = input.write_all(format!("{first}\n").as_bytes()).await;
        while let Some(told) = answers.recv().await {
            let _ = input.write_all(format!("{told}\n").as_bytes()).await;
        }
        let _ = input.flush().await;
    });
    Ok(())
}

/// What the presigner at `url` answered `ask`, `signed` by the server, where it's what the bucket said of the blob.
async fn asked(web: &reqwest::Client, url: &str, signed: [(&str, String); 4], ask: &str) -> Result<Option<PrefetchedResponse>> {
    let mut request = web.post(url).timeout(READS_WITHIN).body(ask.to_owned());
    for (name, value) in signed {
        request = request.header(name, value);
    }
    let response = request.send().await?;
    let status = response.status().as_u16();
    let headers: BTreeMap<String, String> =
        response.headers().iter().filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_owned()))).collect();
    // What the presigner says itself, as why it won't, is the server's to hear: it asks again.
    if !matches!(status, 200 | 404) || headers.get("content-type").is_some_and(|kind| kind.starts_with("application/problem+json")) {
        return Ok(None);
    }
    let body = BASE64.encode(&response.bytes().await?);
    Ok(Some(PrefetchedResponse { status, headers, body }))
}
