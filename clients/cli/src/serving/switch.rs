//! Which server this machine runs for its network: One Core's release (`bin/one_core`) or the runtime's (`v8/serve`),
//! as the network's `network/server` says (`core/runtime/src/serve/switch.rs`), read before each start. The two never
//! serve the network at once: a switch is a restart of each server, and one of the new kind starts only once none of
//! the old is left.
//!
//! Each server says which it's starting in `servers/<key>/runs`, `{"runs": ..., "at": <ms>}`, before it reads
//! `network/server` again and looks at the others': so of two starting at once on either side of a switch, the later
//! sees the earlier's (the bucket reads what was written, strongly), and waits for it to be gone (`proceeds`). A network
//! or a server that says nothing runs the runtime's (`Runs::of`). Checked in `checks/switch.rs`.

use super::*;
use super::runs::{Other, Runs, proceeds};

use data_encoding::BASE64URL_NOPAD;

/// How often it looks again at whether the other kind's servers are gone: the edge tells a program nothing as they
/// go, so it asks.
const LOOK_AGAIN: Duration = Duration::from_secs(5);

/// How long a server that said it's starting may take to be seen at the edge, in milliseconds: a server says it's
/// starting there within seconds of its program starting it (`START` gives it a minute). One that said so longer ago
/// and isn't seen there isn't starting.
const SEEN_WITHIN: i64 = 60_000;

/// How recently a server that isn't connected was, for it to be coming back (`OneCore.Servers`'s `@left`).
const LEFT: i64 = 60_000;

/// The presigner refused this server, as one the network doesn't list.
#[derive(Debug)]
struct Unlisted;

impl std::fmt::Display for Unlisted {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("the network doesn't list this server")
    }
}

impl std::error::Error for Unlisted {}

/// The network at `address`, as the server whose folder is `here` and which is for `who` asks it.
pub(super) struct Asking {
    client: Arc<Client>,
    network: client::Network,
    key: iroh::SecretKey,
    me: String,
    web: reqwest::Client,
}

impl Asking {
    pub(super) fn new(client: &Arc<Client>, here: &Here, address: &str, who: &str) -> Result<Self> {
        // The server's own token: the list of servers it's on (`OneCore.Edge.token/0`).
        let token = BASE64URL_NOPAD.encode(json!({"list": format!("{who}/")}).to_string().as_bytes());
        let key = client::key(&here.folder.join("home/key"))?;
        let me = key.public().to_string();
        Ok(Self { client: client.clone(), network: client::Network { address: address.to_owned(), token }, key, me, web: client::web()? })
    }

    fn at(&self, path: &str) -> String {
        format!("{}{path}", self.network.address.trim_end_matches('/'))
    }

    /// The blob `blob` of the network's bucket as JSON and its tag, read through its presigner: `null` and none where
    /// it isn't there.
    async fn read(&self, blob: &str) -> Result<(Value, Option<String>)> {
        let ask = json!({"read": blob}).to_string();
        let mut request = self.web.post(self.at("/presigner/read")).timeout(Duration::from_secs(10)).body(ask.clone());
        for (name, value) in self.network.signed(&self.key, "/presigner/read", &ask)? {
            request = request.header(name, value);
        }
        let response = request.send().await?;
        let problem = response.headers().get("content-type").is_some_and(|kind| kind.as_bytes().starts_with(b"application/problem+json"));
        match response.status().as_u16() {
            404 if !problem => Ok((Value::Null, None)),
            200 if !problem => {
                let tag = response.headers().get("etag").and_then(|tag| tag.to_str().ok()).map(String::from);
                Ok((serde_json::from_slice(&response.bytes().await?).unwrap_or(Value::Null), tag))
            }
            403 => Err(Unlisted.into()),
            status => bail!("the presigner answered {status} for {blob}: {}", response.text().await.unwrap_or_default()),
        }
    }

    /// Writes this server's own blob `blob`, over what's there.
    async fn write(&self, blob: &str, value: &Value) -> Result<()> {
        loop {
            let (_, tag) = self.read(blob).await?;
            let ask = match tag {
                Some(tag) => json!({"replace": blob, "tag": tag}),
                None => json!({"write": blob}),
            };
            let ask = BASE64URL_NOPAD.encode(ask.to_string().as_bytes());
            let body = value.to_string();
            let mut request = self.web.put(self.at("/presigner/write")).timeout(Duration::from_secs(10)).header("one-ask", &ask);
            for (name, value) in self.network.signed(&self.key, "/presigner/write", &ask)? {
                request = request.header(name, value);
            }
            let response = request.header("content-length", body.len()).body(body).send().await?;
            match response.status().as_u16() {
                200..300 => return Ok(()),
                // Written meanwhile, as by this server's start before: it's written over again.
                412 => continue,
                status => bail!("the presigner answered {status} writing {blob}: {}", response.text().await.unwrap_or_default()),
            }
        }
    }

    /// The network's other servers, as `proceeds` sees them.
    async fn others(&self) -> Result<Vec<(String, Other)>> {
        let listed: Vec<String> = serde_json::from_value(self.read("network/servers").await?.0).unwrap_or_default();
        let keys: Vec<&String> = listed.iter().filter(|key| **key != self.me).collect();
        if keys.is_empty() {
            return Ok(vec![]);
        }
        let path = "/presence";
        let joined = keys.iter().map(|key| key.as_str()).collect::<Vec<_>>().join(",");
        let mut request = self.web.get(self.at(path)).query(&[("keys", joined)]);
        for (name, value) in self.network.signed(&self.key, path, "")? {
            request = request.header(name, value);
        }
        let presence: Value = request.timeout(Duration::from_secs(10)).send().await?.error_for_status()?.json().await?;
        let now = now() as i64;
        let mut others = vec![];
        for key in keys {
            let (said, _) = self.read(&format!("servers/{key}/runs")).await?;
            let at = &presence["presence"][key];
            let recently = |ms: &Value| ms.as_i64().is_some_and(|ms| now - ms < LEFT);
            let here = at["server_ready"] == true
                || matches!(at["server_daemon_status"].as_str(), Some("starting" | "stopping"))
                || at["connected"] == true
                || recently(&at["last_seen"])
                || said["at"].as_i64().is_some_and(|said| now - said < SEEN_WITHIN);
            others.push((key.clone(), Other { runs: Runs::of(&said), here }));
        }
        Ok(others)
    }

    /// Which server the network runs, as `network/server` says, the runtime's where it says none, once this server may
    /// start it (`proceeds`). A server can't start without its network's edge, so one that can't be asked yet is
    /// asked again, as the server would wait for it.
    pub(super) async fn chosen(&self) -> Runs {
        loop {
            let chosen = async {
                let runs = Runs::of(&self.read("network/server").await?.0);
                self.write(&format!("servers/{}/runs", self.me), &json!({"runs": runs.name(), "at": now() as i64})).await?;
                let network = Runs::of(&self.read("network/server").await?.0);
                let others = self.others().await?;
                let held: Vec<String> = others.iter().filter(|(_, o)| o.here && o.runs != runs).map(|(k, _)| k.clone()).collect();
                anyhow::Ok((runs, proceeds(runs, network, &others.into_iter().map(|(_, o)| o).collect::<Vec<_>>()), held))
            };
            match chosen.await {
                Ok((runs, true, _)) => return runs,
                // A server the network doesn't list yet, as one `one serve on` is adding, is refused the rest of it, and
                // reads which server the network runs as this machine's device (`Client::network_server`): none in a new
                // network's first, which the runtime's server lets in and sets the network up (`Server::set_up`).
                Err(error) if error.is::<Unlisted>() => match self.client.network_server().await {
                    Ok(said) => return Runs::of(&said),
                    Err(error) => println!("Couldn't ask the network's edge which server it runs, so it's asked again: {error:#}"),
                },
                Ok((runs, false, held)) if !held.is_empty() => println!(
                    "Waiting for {} to be gone before it starts the {} server, so the two never serve the network at once",
                    held.join(", "),
                    runs.name()
                ),
                Ok(_) => println!("The network's server changed as it read it, so it's read again"),
                Err(error) => println!("Couldn't ask the network's edge which server it runs, so it's asked again: {error:#}"),
            }
            tokio::time::sleep(LOOK_AGAIN).await;
        }
    }
}
