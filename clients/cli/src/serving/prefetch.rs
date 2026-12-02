//! What the server's start reads of its bucket, asked as its runtime boots: the server keeps the asks of the presigner
//! its last start made, in its home's `prefetch`, and this asks them again as it starts the server, telling it each
//! answer on its input as it comes (`Told::Prefetching`, `Told::Prefetched`), so it's there when the server asks, as
//! Windows' Prefetcher reads what a program's start read last time. The server takes each once, as it starts, and only
//! from this, its own input, so what it's told was what the bucket said after it was started (`OneCore.Bucket.Prefetch`).

use std::collections::{BTreeMap, BTreeSet};

use client::serve::{Prefetched, PrefetchedResponse};
use data_encoding::{BASE64, BASE64URL_NOPAD};
use tokio::process::ChildStdin;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::task::{JoinHandle, JoinSet};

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

/// What's telling each server it started its answers, by its process: what cuts it short, and the task, which holds
/// the server's input until it's done and then gives it back (`told`).
static TELLING: std::sync::Mutex<Vec<(u32, oneshot::Sender<()>, JoinHandle<ChildStdin>)>> = std::sync::Mutex::new(Vec::new());

/// Asks the presigner at `address` each of `asks` as `server`, whose key is kept in `home` and which is for `who`,
/// and tells it each answer on its input, starting with what it asks. It's told every one, an answer or none, once,
/// and all of them before anything else it's told (`told`).
pub(super) fn start(server: &mut Child, home: &Path, address: &str, who: &str, asks: Vec<String>) -> Result<()> {
    let key = client::key(&home.join("key"))?;
    // The server's own token: the list of servers it's on (`OneCore.Edge.token/0`).
    let token = BASE64URL_NOPAD.encode(json!({"list": format!("{who}/")}).to_string().as_bytes());
    let network = client::Network { address: address.to_owned(), token };
    let url = format!("{}/presigner/read", address.trim_end_matches('/'));
    // Its input is the program's again to tell it what else it's told once this has told it all (`told`).
    let mut input = server.stdin.take().context("the server's input")?;
    let web = client::web()?;
    let (answered, mut answers) = mpsc::unbounded_channel();
    let at_once = Arc::new(Semaphore::new(AT_ONCE));
    let first = Told::Prefetching { prefetching: asks.clone() };
    let mut untold: BTreeSet<String> = asks.iter().cloned().collect();
    let mut asking = JoinSet::new();
    for ask in asks {
        let signed = network.signed(&key, "/presigner/read", &ask)?;
        let (url, web, answered, at_once) = (url.clone(), web.clone(), answered.clone(), at_once.clone());
        asking.spawn(async move {
            let _turn = at_once.acquire().await;
            let response = asked(&web, &url, signed, &ask).await.ok().flatten();
            let _ = answered.send(Prefetched { ask, response });
        });
    }
    drop(answered);
    let (cut, mut cut_short) = oneshot::channel();
    let telling = tokio::spawn(async move {
        let mut tell = async |told: Told| {
            let _ = input.write_all(format!("{told}\n").as_bytes()).await;
            let _ = input.flush().await;
        };
        tell(first).await;
        loop {
            tokio::select! {
                prefetched = answers.recv() => match prefetched {
                    Some(prefetched) => {
                        untold.remove(&prefetched.ask);
                        tell(Told::Prefetched { prefetched }).await;
                    }
                    None => break,
                },
                // Those still being asked are told as none, and no longer asked (`asking`, dropped).
                _ = &mut cut_short => {
                    for ask in std::mem::take(&mut untold) {
                        tell(Told::Prefetched { prefetched: Prefetched { ask, response: None } }).await;
                    }
                    break;
                }
            }
        }
        drop(asking);
        input
    });
    let mut all = TELLING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    all.retain(|(_, _, telling)| !telling.is_finished());
    all.extend(server.id().map(|id| (id, cut, telling)));
    Ok(())
}

/// Returns once `server` has been told every answer it was promised, those still being asked as none, with its input
/// given back, so what it's told next is told after them: a server that has started may not have asked them.
pub(super) async fn told(server: &mut Child) {
    let Some(id) = server.id() else { return };
    let telling = {
        let mut all = TELLING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        all.iter().position(|(of, ..)| *of == id).map(|at| all.swap_remove(at))
    };
    if let Some((_, cut, telling)) = telling {
        let _ = cut.send(());
        server.stdin = telling.await.ok();
    }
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
