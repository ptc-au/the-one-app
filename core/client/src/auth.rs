//! How a device gets into its network and stays there: the network's address, in its home's `network`, and the token
//! it shows there, in `token` beside it (`Network`, `NetworkConfig`), asking to be let in by a code
//! (`DeviceAuthorization`, RFC 8628), and renewing its token while it's in (`sessions`).

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use data_encoding::BASE64URL_NOPAD;
use iroh::{EndpointAddr, EndpointId, SecretKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::time::sleep;

use crate::poll::{Heard, heard};
use crate::{Client, build, device_info, hex, web, name, cache::write, status::nobody, state::{State, Connection}, transport::{CONNECT, Link, accept}};

/// A network's address, and the token this machine shows there: what says it's one of the network's own.
#[derive(Clone, Deserialize)]
pub struct Network {
    pub address: String,
    pub token: String,
}

impl Network {
    /// The headers of an ask of `path` at the address, with `body`: `key`'s signature of it, and the token. The pieces
    /// there check both (`core/edge/ask.ts`), and a server signs the same bytes (`core/runtime/src/bindings/edge.rs`).
    pub fn signed(&self, key: &SecretKey, path: &str, body: &str) -> Result<[(&'static str, String); 4]> {
        let at = (millis(SystemTime::now())? + SKEW.load(Ordering::Relaxed)).to_string();
        let signature = key.sign(format!("one/ask/1\n{path}\n{at}\n{body}").as_bytes());
        Ok([
            ("one-key", key.public().to_string()),
            ("one-at", at),
            ("one-signature", hex(&signature.to_bytes())),
            ("one-token", self.token.clone()),
        ])
    }

    /// What a run of the client on the device with the key `device` shows the relay here, which `attestation` is the
    /// device's word for: the device's token, the device's key, the attestation, and whether the run answers the
    /// device's own tools (`DeviceTools`), `tools` or `none`, joined by dots. A server asking the device asks only its
    /// runs that do, never a `one` command run from a terminal, which answers none.
    pub(crate) fn shown(&self, device: &SecretKey, attestation: &str, tools: bool) -> Self {
        let tools = if tools { "tools" } else { "none" };
        Self { address: self.address.clone(), token: format!("{}.{}.{attestation}.{tools}", self.token, device.public()) }
    }

    /// The servers acting for `of`, a user's or a group's prefix, as the presigner at the address says: the ones on their
    /// list and then the ones acting for the network, which act for everyone. Each is its key, reached through the
    /// relay there until a straighter path is found.
    pub(crate) async fn servers(&self, key: &SecretKey, of: &str) -> Result<Vec<EndpointAddr>> {
        let url = format!("{}/presigner/servers", self.address.trim_end_matches('/'));
        let (status, response) =
            ask(self, key, "/presigner/servers", "", || Ok(web()?.get(&url).timeout(CONNECT).query(&[("of", of)])), &|_| {}).await?;
        if !status.is_success() {
            bail!("{}", response["detail"].as_str().unwrap_or("the presigner refused"))
        }
        let relays = crate::transport::relays(&self.address)?;
        let keys = response["servers"].as_array().context("the presigner listed no servers")?;
        keys.iter()
            .map(|key| {
                let key: EndpointId = key.as_str().unwrap_or_default().parse().context("that isn't a server's key")?;
                Ok(relays.iter().cloned().fold(EndpointAddr::new(key), EndpointAddr::with_relay_url))
            })
            .collect()
    }

    /// Which of `servers`, by their keys, the relay at the address says are ready (`server_ready`: on, joined and keeping
    /// up with its heartbeats), as `/presence` says of them: a server that's stuck still answers a handshake, which
    /// only the relay's heartbeat tells apart from one that's keeping up.
    pub(crate) async fn ready(&self, key: &SecretKey, servers: &[EndpointId]) -> Result<Vec<EndpointId>> {
        let url = format!("{}/presence", self.address.trim_end_matches('/'));
        let keys = servers.iter().map(ToString::to_string).collect::<Vec<_>>().join(",");
        let (status, response) =
            ask(self, key, "/presence", "", || Ok(web()?.get(&url).timeout(CONNECT).query(&[("keys", keys.as_str())])), &|_| {}).await?;
        if !status.is_success() {
            bail!("{}", response["detail"].as_str().unwrap_or("the relay refused"))
        }
        Ok(servers.iter().filter(|server| response["presence"][server.to_string()]["server_ready"] == true).copied().collect())
    }

    /// The latest build of each name the network's update has (`one/macos-aarch64`, `one-cli/linux-x86_64`), as its
    /// edge says (`/relay/update`).
    pub(crate) async fn latest(&self, key: &SecretKey) -> Result<serde_json::Map<String, Value>> {
        let url = format!("{}/relay/update", self.address.trim_end_matches('/'));
        let (status, response) = ask(self, key, "/relay/update", "", || Ok(web()?.get(&url).timeout(CONNECT * 3)), &|_| {}).await?;
        if !status.is_success() {
            bail!("{}", response["detail"].as_str().unwrap_or("the relay refused"))
        }
        Ok(response["latest"].as_object().cloned().unwrap_or_default())
    }
}

/// What a client keeps of its network, in the file `network` of its home: the network's address, which whatever
/// set the client up put there, where a device asks there to be let in, once it has looked, and once the device is
/// someone's, whose it is and the build it was when it got that, which it said as it asked. Its token to the relay
/// there is kept in the file `token` beside it (`keep_token`), so that anyone reading `network` for an address
/// prints nothing secret.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct NetworkConfig {
    pub(crate) address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    authorization_server: Option<AuthorizationServer>,
    /// The token this device shows its network's relay, kept in the file `token` of its home (`token`, `keep_token`),
    /// never in `network`.
    #[serde(skip)]
    pub(crate) token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) who: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) build: Option<String>,
}

/// Where a device asks its network to be let in, as the network's metadata says: the authorization server that its
/// protected resource names (RFC 9728), and that server's device authorization endpoint and token endpoint (RFC
/// 8414, RFC 8628).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct AuthorizationServer {
    device_authorization_endpoint: String,
    token_endpoint: String,
}

impl AuthorizationServer {
    /// Looks for it at the network's address, `address`.
    async fn discovered(address: &str) -> Result<Self> {
        let web = web()?;
        let read = |url: String| {
            let web = web.clone();
            async move {
                anyhow::Ok(web.get(url).timeout(CONNECT * 3).send().await?.error_for_status()?.json::<Value>().await?)
            }
        };
        let resource = read(format!("{}/.well-known/oauth-protected-resource", address.trim_end_matches('/'))).await?;
        let issuer =
            resource["authorization_servers"][0].as_str().context("the network names no authorization server")?;
        let issuer: reqwest::Url = issuer.parse().with_context(|| format!("{issuer} isn't an address"))?;
        let at = format!(
            "{}/.well-known/oauth-authorization-server{}",
            issuer.origin().ascii_serialization(),
            issuer.path()
        );
        serde_json::from_value(read(at.trim_end_matches('/').to_owned()).await?)
            .context("the network's authorization server lets no device in by a code")
    }
}

/// A code a device that isn't in its network is let in by, as the network's authorization server gave it (RFC 8628),
/// which it asked for naming its key as its `client_id` and signing what it asked with it, so the code is only ever
/// for this key. A device's person sees the `link` and `code`, and nothing else of it is said anywhere.
#[derive(Clone, Serialize)]
pub struct DeviceAuthorization {
    /// Where its person lets it in: a page at the network's address, carrying the code.
    pub link: String,
    /// The code, as it's shown: WDJB-MJHT.
    pub code: String,
    /// Where it asks for its answer.
    #[serde(skip)]
    token_endpoint: String,
    #[serde(skip)]
    key: SecretKey,
    /// What the device asks for its answer with, which only it was given.
    #[serde(skip)]
    device_code: String,
    /// How long it waits between asks.
    #[serde(skip)]
    interval: Duration,
    /// When the code ends, as the authorization server said.
    #[serde(skip)]
    expires: Instant,
}

impl PartialEq for DeviceAuthorization {
    fn eq(&self, other: &Self) -> bool {
        self.device_code == other.device_code
    }
}

impl std::fmt::Debug for DeviceAuthorization {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceAuthorization").field("link", &self.link).field("code", &self.code).finish_non_exhaustive()
    }
}

impl DeviceAuthorization {
    /// Asks the network's authorization server for a code to let the device with `key` in by, under this
    /// machine's name, with its X-Wing key, and the `command` that ran it if a terminal did, which the network lists it by.
    async fn request(server: &AuthorizationServer, key: &SecretKey, command: Option<&str>) -> Result<Self> {
        // Its X-Wing key, signed by its own, goes with it, so whoever lets it in encrypts its person's key to it.
        let mut ask = vec![("client_id", key.public().to_string()), ("name", name()), ("x_wing", crate::sealed::x_wing(key))];
        ask.extend(command.map(|command| ("command", command.to_owned())));
        let ask = serde_urlencoded::to_string(ask)?;
        let (given, response) = ask_edge(&server.device_authorization_endpoint, key, FORM, ask).await?;
        let (true, Some(link), Some(code), Some(device_code)) = (
            given,
            response["verification_uri_complete"].as_str(),
            response["user_code"].as_str(),
            response["device_code"].as_str(),
        ) else {
            bail!("{}", response["error_description"].as_str().unwrap_or("the network's edge gave this device no code"))
        };
        let halves: Vec<String> = code.as_bytes().chunks(4).map(|half| String::from_utf8_lossy(half).into()).collect();
        Ok(Self {
            link: link.to_owned(),
            code: halves.join("-"),
            token_endpoint: server.token_endpoint.clone(),
            key: key.clone(),
            device_code: device_code.to_owned(),
            interval: Duration::from_secs(response["interval"].as_u64().unwrap_or(5)),
            expires: Instant::now() + Duration::from_secs(response["expires_in"].as_u64().unwrap_or(30 * 60)),
        })
    }

    /// What this device's QR code says: the link a device of its person's opens with its camera to let it in (Let In,
    /// in Devices), with its code and its key, so one that holds their key encrypts it to this device's own as it does
    /// (`apps/sign-in/client/let-in.tsx`).
    pub fn scanned(&self) -> String {
        let origin = self.link.split("/sign-in/").next().unwrap_or_default();
        format!("{origin}/settings/sign-in/devices?let_in={}&key={}", self.code.replace('-', ""), self.key.public())
    }

    /// Waits for this device's person to answer, asking the network's authorization server as often as it allows,
    /// and at once when told it's approved or its person is back (`Client::approved`, `Client::reconnect`), and again
    /// after an ask that wasn't answered, as a phone that's offline for a moment asks: `Ok` once they approved it, or
    /// why it isn't, if they stopped it or its code ended first. A code that ended isn't asked about again until it's
    /// told, as nobody is there to see it was replaced: a device left showing one asked all night (2 to 5 Dec).
    async fn wait_for_approval(&self, told: &tokio::sync::Notify) -> Result<(), NotApproved> {
        let mut interval = self.interval;
        loop {
            let told_now = tokio::select! {
                _ = sleep(interval) => false,
                _ = told.notified() => true,
            };
            if !told_now && Instant::now() > self.expires {
                told.notified().await;
            }
            let ask = serde_urlencoded::to_string([
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", &self.device_code),
                ("client_id", &self.key.public().to_string()),
            ])
            .expect("a form of strings is one");
            let answer = ask_edge(&self.token_endpoint, &self.key, FORM, ask).await.ok();
            match heard(interval, answer.as_ref().map(|(given, response)| (*given, response))) {
                Heard::Again(next) => interval = next,
                Heard::Answered(answered) => return answered,
            }
        }
    }
}

/// Why a device isn't in its network now, where it says: its person stopped it where they signed in, its code ended
/// first, or it was in and was removed since. The app says it on the sign-in page it shows the next code on, told it
/// as `why`, in these same words (`apps/sign-in/edge/page`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NotApproved {
    Denied,
    Expired,
    Removed,
}

impl NotApproved {
    /// How the sign-in page is told it.
    pub fn why(self) -> &'static str {
        match self {
            Self::Denied => "denied",
            Self::Expired => "expired",
            Self::Removed => "removed",
        }
    }
}

impl std::fmt::Display for NotApproved {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Denied => "It was denied where you signed in.",
            Self::Expired => "Its code expired before it was approved. Try again.",
            Self::Removed => "This device was removed from your network.",
        })
    }
}

impl std::error::Error for NotApproved {}

/// What a device sends where it asks to be let in, as RFC 8628 has it.
const FORM: &str = "application/x-www-form-urlencoded";

/// Asks the network's edge at `url`, with `body` signed by `key`. Gives whether it agreed, and what it said.
async fn ask_edge(url: &str, key: &SecretKey, content_type: &str, body: String) -> Result<(bool, Value)> {
    ask_edge_within(url, key, content_type, body, Some(CONNECT * 3), &|_| {}).await
}

/// Asks as `ask_edge` does, waiting up to `wait` for the answer, or for as long as it takes, and handing `progress` what
/// the edge says meanwhile of what it's doing for it, as MCP's progress notifications say it (`message`).
async fn ask_edge_within(url: &str, key: &SecretKey, content_type: &str, body: String, wait: Option<Duration>, progress: &(dyn Fn(&str) + Sync)) -> Result<(bool, Value)> {
    let parsed: reqwest::Url = url.parse().with_context(|| format!("{url} isn't an address"))?;
    let network = Network { address: parsed.origin().ascii_serialization(), token: String::new() };
    let request = || {
        let asked = web()?.post(url).header("content-type", content_type).header("accept", "application/json, text/event-stream").body(body.clone());
        Ok(match wait {
            Some(wait) => asked.timeout(wait),
            None => asked,
        })
    };
    let (status, response) = ask(&network, key, parsed.path(), &body, request, progress).await?;
    Ok((status.is_success(), response))
}


/// How far this device's clock is from the edge's, in milliseconds, as the edge last said (`ask`).
static SKEW: AtomicI64 = AtomicI64::new(0);

impl Network {
    /// Whether the endpoint whose key is `endpoint`, showing `token`, is one of the network's own, as its edge says
    /// (`/relay/admits`), asked by `key`, one of the network's servers: the device it runs for, which is itself for a
    /// server, or `None` where it isn't.
    pub async fn admits(&self, key: &SecretKey, endpoint: &str, token: Option<&str>) -> Result<Option<String>> {
        let url = format!("{}/relay/admits", self.address.trim_end_matches('/'));
        let body = serde_json::json!({ "key": endpoint, "token": token }).to_string();
        let (status, response) = ask(self, key, "/relay/admits", &body, || Ok(web()?.post(&url).timeout(CONNECT).body(body.clone())), &|_| {}).await?;
        if !status.is_success() {
            bail!("{}", response["detail"].as_str().unwrap_or("the edge refused"))
        }
        Ok(response["device"].as_str().map(str::to_owned))
    }
}

impl Network {
    /// Who this device's person is, the keys of their apps and the grants they made, as the network's edge lists them
    /// (`/sign-in/mine`), which no server can change: what a call a server passes on is checked against
    /// (`crate::signed`). `None` where it doesn't know this device, or has no sign-in to ask.
    pub(crate) async fn mine(&self, key: &SecretKey) -> Result<Option<crate::signed::Theirs>> {
        let url = format!("{}/sign-in/mine", self.address.trim_end_matches('/'));
        let (status, response) = ask(self, key, "/sign-in/mine", "", || Ok(web()?.get(&url).timeout(CONNECT)), &|_| {}).await?;
        if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !status.is_success() {
            bail!("{}", response["detail"].as_str().unwrap_or("the edge refused"))
        }
        Ok(Some(serde_json::from_value(response).context("the edge's list of this device's person's devices")?))
    }
}

/// Now, in ms since 1970, by the edge's clock as far as this device last heard it (`SKEW`): when a call is signed, and
/// what one's time is checked against.
pub(crate) fn now() -> u64 {
    (millis(SystemTime::now()).unwrap_or_default() + SKEW.load(Ordering::Relaxed)).max(0) as u64
}

fn millis(time: SystemTime) -> Result<i64> {
    Ok(time.duration_since(UNIX_EPOCH)?.as_millis().try_into()?)
}

/// Sends what `request` makes, signed by `key` as an ask of `path` with `body` at `network`'s edge, and gives its
/// status and what it said. One the edge refuses for this device's clock (`RequestTimeTooSkewed`, as S3 says) is
/// signed again by the edge's clock, its `Date`, and sent once more, as AWS's SDKs do: the device keeps how far its
/// clock is from the edge's for every ask after.
async fn ask(
    network: &Network,
    key: &SecretKey,
    path: &str,
    body: &str,
    request: impl Fn() -> Result<reqwest::RequestBuilder>,
    progress: &(dyn Fn(&str) + Sync),
) -> Result<(reqwest::StatusCode, Value)> {
    let mut again = true;
    loop {
        let mut ask = request()?;
        for (name, value) in network.signed(key, path, body)? {
            ask = ask.header(name, value);
        }
        let sent = ask.send().await?;
        let status = sent.status();
        let date = sent.headers().get(reqwest::header::DATE).and_then(|date| httpdate::parse_http_date(date.to_str().ok()?).ok());
        let response = answer(sent, progress).await?;
        // The edge's `Date` is to the second, so its time is taken as the middle of that second.
        if let Some(edge) = date.filter(|_| again && response["code"] == "RequestTimeTooSkewed") {
            SKEW.store(millis(edge)? + 500 - millis(SystemTime::now())?, Ordering::Relaxed);
            again = false;
            continue;
        }
        return Ok((status, response));
    }
}

/// What the edge answered: its JSON, or where it answers as a stream of server-sent events, as MCP's streamable HTTP has
/// it for a call that takes a while, its progress notifications, each with a `message` handed to `progress`, and then its
/// answer.
async fn answer(mut sent: reqwest::Response, progress: &(dyn Fn(&str) + Sync)) -> Result<Value> {
    let streamed = sent.headers().get(reqwest::header::CONTENT_TYPE).is_some_and(|kind| kind.as_bytes().starts_with(b"text/event-stream"));
    if !streamed {
        return Ok(sent.json().await?);
    }
    let mut read = Vec::new();
    while let Some(chunk) = sent.chunk().await? {
        read.extend_from_slice(&chunk);
        while let Some(end) = read.windows(2).position(|two| two == b"\n\n") {
            let event: Vec<u8> = read.drain(..end + 2).collect();
            let event = String::from_utf8_lossy(&event);
            let Some(data) = event.lines().find_map(|line| line.strip_prefix("data: ")) else { continue };
            let message: Value = serde_json::from_str(data)?;
            if message["method"] != "notifications/progress" {
                return Ok(message);
            }
            if let Some(said) = message["params"]["message"].as_str() {
                progress(said);
            }
        }
    }
    bail!("The edge's answer ended before it was said")
}

/// The file a client's token is kept in, beside its `network`: it holds the token and nothing else, and only this
/// module reads or writes it (`token`, `keep_token`, `forget_token`), and `key` when it makes a key anew.
fn token_file(home: &Path) -> PathBuf {
    home.join("token")
}

/// The token kept in `home`, where it's there.
fn token(home: &Path) -> Option<String> {
    fs::read_to_string(token_file(home)).ok()
}

/// Keeps `token` in `home`, in the file beside `network` that holds nothing else, which its owner alone may read.
fn keep_token(home: &Path, token: &str) -> Result<()> {
    let file = token_file(home);
    write(&file, token.as_bytes())?;
    #[cfg(unix)]
    fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
    Ok(())
}

/// Drops the token kept in `home`, where it was kept: a device that's nobody's, or someone else's, has none.
pub(crate) fn forget_token(home: &Path) -> Result<()> {
    match fs::remove_file(token_file(home)) {
        Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
        _ => Ok(()),
    }
}

impl NetworkConfig {
    /// What a client of the network at `address` keeps before it has joined it.
    pub(crate) fn at(address: &str) -> Self {
        Self { address: address.to_owned(), authorization_server: None, token: None, who: None, build: None }
    }

    /// What's kept in `home`, where there's a `network` in it: `network`, and the token in `token` beside it.
    pub(crate) fn read(home: &Path) -> Result<Option<Self>> {
        let kept = match fs::read(home.join("network")) {
            Ok(kept) => kept,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error).with_context(|| format!("couldn't read {}", home.join("network").display())),
        };
        let mut config: Self = serde_json::from_slice(&kept).context("`network` isn't a network's address")?;
        config.token = token(home);
        Ok(Some(config))
    }

    /// Keeps this in `home`: the token in `token` beside `network`, or it dropped where this has none, and `network`,
    /// which holds nothing secret. It's the only way `network` is written.
    fn write(&self, home: &Path) -> Result<()> {
        match &self.token {
            Some(token) => keep_token(home, token)?,
            None => forget_token(home)?,
        }
        write(&home.join("network"), &serde_json::to_vec(self)?)
    }

    /// How long the token this client has lasts, by when it says it ends: nothing if it has none. It's renewed as it
    /// ends, when the network's relay closes the run that showed it (`relay.rs`) and no server takes it.
    fn left(&self) -> Duration {
        self.ends().duration_since(SystemTime::now()).unwrap_or_default()
    }

    /// When the token this client has ends, as it says: at once if it has none.
    pub(crate) fn ends(&self) -> SystemTime {
        let claims = self.token.as_ref().and_then(|token| BASE64URL_NOPAD.decode(token.as_bytes()).ok());
        let until =
            claims.and_then(|claims| serde_json::from_slice::<Value>(&claims).ok()).and_then(|claims| claims["until"].as_u64());
        UNIX_EPOCH + Duration::from_millis(until.unwrap_or_default())
    }

    /// Asks the network's edge for this device's token, signed with its key, and keeps it in `home` with whose
    /// device it is (`store_token`). Gives whether the device is someone's. One that's nobody's drops its token,
    /// which nothing takes now, and keeps whose it was and what it kept for them: the edge's word alone takes
    /// nothing else from it, and what it kept goes only once someone else signs in on it.
    /// `background` is a renewal's (`rpc::background`): a network whose servers sleep isn't woken for it.
    async fn admit(&mut self, key: &SecretKey, home: &Path, command: Option<&str>, background: bool) -> Result<bool> {
        let ask = json!({"jsonrpc": "2.0", "id": 1, "method": "one/token", "params": {"build": device_info(command), "_meta": {"background": background}}});
        let mcp = format!("{}/mcp", self.address.trim_end_matches('/'));
        let (_, response) = ask_edge(&mcp, key, "application/json", ask.to_string()).await?;
        if nobody(&response["error"]) {
            if self.token.take().is_some() {
                self.write(home)?;
            }
            return Ok(false);
        }
        if response["result"].is_null() {
            bail!("{}", response["error"]["message"].as_str().unwrap_or("the network's edge gave this device no token"))
        }
        self.store_token(&response["result"], home)?;
        Ok(true)
    }

    /// Asks the network's authorization server for a code this device is let in by, signed with its key.
    async fn device_code(&mut self, key: &SecretKey, home: &Path, command: Option<&str>) -> Result<DeviceAuthorization> {
        let server = match self.authorization_server.clone() {
            Some(server) => server,
            None => AuthorizationServer::discovered(&self.address).await?,
        };
        let requested = DeviceAuthorization::request(&server, key, command).await;
        // What it found is kept for the next time, and what didn't answer is looked for again then.
        self.authorization_server = requested.is_ok().then_some(server);
        self.write(home)?;
        requested
    }

    /// Keeps a token this device was given, `{token, who}`, in `home`. Once the device is someone else's, what it kept
    /// of whoever's it was goes.
    fn store_token(&mut self, given: &Value, home: &Path) -> Result<()> {
        let (Some(token), Some(who)) = (given["token"].as_str(), given["who"].as_str()) else {
            bail!("this device was given no token")
        };
        let someone_else = self.who.as_deref() != Some(who);
        (self.token, self.who, self.build) = (Some(token.to_owned()), Some(who.to_owned()), Some(build().to_owned()));
        if someone_else { self.keep(home) } else { self.write(home) }
    }

    /// Keeps this in `home`, and nothing it kept for whoever's the device was before.
    fn keep(&self, home: &Path) -> Result<()> {
        for cached in ["cache", "files"] {
            match fs::remove_dir_all(home.join(cached)) {
                Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
                _ => {}
            }
        }
        self.write(home)
    }
}

/// How soon a token that couldn't be asked for is asked for again: the device may be offline.
const AGAIN: Duration = Duration::from_secs(60);

/// Moves a device on where it is with its network (`State`), for as long as its client is open: asks for its token
/// while it's opening, renews it while it's in, and waits for its person to approve it while it shows a code. One
/// whose network didn't answer as it opened is asked about again as its network is (`reconnecting`). A server saying
/// the device is nobody's asks the address too (`Client::taken_out`), through the same `admit`. Each waits for the
/// device to be in or out, not for what its network answers meanwhile.
pub(crate) async fn sessions(client: std::sync::Weak<Client>) {
    // Why it asks for a new code, when it does: its last one was denied or expired.
    let mut why = None;
    // How long until it renews its token, while it's in.
    let mut renews = None;
    loop {
        let Some(open) = client.upgrade() else { return };
        let mut state = open.state.subscribe();
        let now = state.borrow_and_update().clone();
        let moved = |state: &State| !state.same_session(&now);
        match &now {
            State::Opening { .. } => {
                renews = Some(open.admit(&now, why.take(), false).await);
                drop(open);
                if state.wait_for(moved).await.is_err() {
                    return;
                }
            }
            State::SignedIn { .. } => {
                // A network on one machine has no token to renew. Renewing says which build this is and its command (`device_info`),
                // which its network keeps as the device's one record of it: so it's renewed as it starts and each
                // time it's back online, as well as as it ends, and the device's record is the program that last
                // started or came back, not one that last renewed up to an hour before.
                if open.config().is_none() {
                    drop(open);
                    if state.wait_for(moved).await.is_err() {
                        return;
                    }
                    continue;
                }
                let left = renews.take().unwrap_or(Duration::ZERO);
                drop(open);
                let offline = now.connection() != Connection::Online;
                let back = |state: &State| offline && state.connection() == Connection::Online;
                tokio::select! {
                    _ = sleep(left) => {}
                    changed = state.wait_for(|state| moved(state) || back(state)) => match changed.map(|state| moved(&state)) {
                        Err(_) => return,
                        Ok(true) => continue,
                        Ok(false) => {}
                    },
                }
                let Some(open) = client.upgrade() else { return };
                renews = Some(open.renew(&now).await);
            }
            State::SignIn { code, .. } => {
                let approval = open.approval.clone();
                drop(open);
                let answered = tokio::select! {
                    answered = code.wait_for_approval(&approval) => answered,
                    changed = state.wait_for(moved) => if changed.is_err() { return } else { continue },
                };
                let Some(open) = client.upgrade() else { return };
                why = answered.err();
                open.moved(|_| Some(State::Opening { connection: Connection::Connecting }));
            }
        }
    }
}

impl Client {
    /// Asks its network's edge one MCP request at `/mcp`, signed by this device's key, and gives its answer: what
    /// only the edge answers, as the page an assistant shows an app's tool in (`core/edge/mcp/mcp.ts`), which none
    /// of the network's servers has.
    pub async fn ask_edge(&self, message: &[u8]) -> Result<Vec<u8>> {
        let address = self.address.as_deref().context("A network on one machine has no edge")?;
        let body = String::from_utf8(message.to_vec())?;
        let url = format!("{}/mcp", address.trim_end_matches('/'));
        let (_, response) = ask_edge(&url, &self.key, "application/json", body).await?;
        Ok(serde_json::to_vec(&response)?)
    }

    /// Asks its network's edge `message`, signed by this device's key, as it would ask a server, for when none answers
    /// over iroh, as when the machine every server ran on is off or its network dropped: the edge holds it until a
    /// server takes it, for as long as this waits (`forward` in `core/edge/origin.ts`), which is till the request's own
    /// timeout ends it (`rpc`), and wakes the network's Cloudflare server for it, which then answers it. Unanswered
    /// (`unanswered`) where the edge couldn't be asked, as a device that's offline is, or this network has no edge.
    pub(crate) async fn held(&self, message: &[u8]) -> Result<Vec<u8>> {
        let Some(address) = self.address.as_deref() else { return Err(crate::rpc::unanswered().into()) };
        let url = format!("{}/mcp", address.trim_end_matches('/'));
        let (_, response) = ask_edge_within(&url, &self.key, "application/json", String::from_utf8(message.to_vec())?, None, &|_| {
                self.connection_moved(Connection::Waking);
            })
            .await
            .map_err(|_| crate::rpc::unanswered())?;
        let says = |reason: &str| response["error"]["data"]["details"].as_array().is_some_and(|details| details.iter().any(|detail| detail["reason"] == reason));
        // The edge reached, and says none of the network's servers is on or on its way (`NETWORK_ASLEEP`, only for a
        // request in the background, which it neither holds nor wakes one for), or that none answered, as while one
        // restarts, which is asked again.
        if says("NETWORK_ASLEEP") {
            return Err(crate::rpc::asleep().into());
        }
        if says("NETWORK_WAKING") {
            return Err(crate::rpc::waking().into());
        }
        if says("NO_SERVER_ANSWERED") {
            return Err(crate::rpc::unanswered().into());
        }
        Ok(serde_json::to_vec(&response)?)
    }

    /// Signs this device out, as its person does once they've removed it from their devices: what it kept of
    /// theirs goes now, as it would for someone else signing in on it, and it opens again as a device that isn't in.
    pub async fn sign_out(&self) -> Result<()> {
        let _one = self.admitting.lock().await;
        let mut config = self.config().context("A device signs out of a network with an address")?;
        (config.token, config.who) = (None, None);
        config.keep(&self.home)?;
        self.moved(|_| Some(State::Opening { connection: Connection::Connecting }));
        Ok(())
    }

    /// What this client keeps of its network, as it is now in its home, where every client of the device keeps
    /// it: nothing for a network on one machine.
    fn config(&self) -> Option<NetworkConfig> {
        let address = self.address.as_deref()?;
        Some(NetworkConfig::read(&self.home).ok().flatten().unwrap_or_else(|| NetworkConfig::at(address)))
    }

    /// Asks its network's address for this device's token, one ask at a time, while it's still where `from` is with
    /// its network (`State::same_session`), and moves it on by what that says (`State::moves_to`): in, with the
    /// token, or out, with a code to be let in by. Only the address says a device is nobody's, never a server alone,
    /// and an address that doesn't answer takes nothing from one that's in: it carries on with the token it has, and
    /// one with none stays opening, while its network is offline. `why` is why it asks for a new code, if it does: its
    /// last one was denied or expired. Gives how long until it asks again, while it's in.
    pub(crate) async fn admit(&self, from: &State, why: Option<NotApproved>, background: bool) -> Duration {
        let _one = self.admitting.lock().await;
        let Some(mut config) = self.config().filter(|_| self.state.borrow().same_session(from)) else { return AGAIN };
        let failed = match config.admit(&self.key, &self.home, self.terminal(), background).await {
            Ok(true) => match self.relink(&config).await {
                Ok(()) => {
                    // Its address answered, which says nothing of whether its servers talk with it.
                    self.moved(|now| match now.connection() {
                        Connection::Behind(why) => now.with(Connection::Behind(why)),
                        _ => Some(State::SignedIn { connection: Connection::Online }),
                    });
                    self.rewatch().await;
                    return config.left();
                }
                Err(error) => error,
            },
            Ok(false) => {
                let removed = config.who.is_some().then_some(NotApproved::Removed);
                match config.device_code(&self.key, &self.home, self.terminal()).await {
                    Ok(code) => {
                        self.moved(|_| Some(State::SignIn { code: Box::new(code), why: why.or(removed) }));
                        return AGAIN;
                    }
                    Err(error) => error,
                }
            }
            Err(error) => error,
        };
        let failed = failed.context(format!("Couldn't join the network at {}", config.address));
        // A device that's in carries on with the token it has, and asks again soon.
        let signed_in = matches!(from, State::SignedIn { .. }) || config.token.is_some();
        if !signed_in {
            self.report(json!({"name": "one.client.join", "error": format!("{failed:#}")}));
        }
        let connection = Connection::Offline;
        self.moved(|now| match signed_in {
            true => Some(State::SignedIn { connection }),
            false => now.with(connection),
        });
        AGAIN
    }

    /// Asks for this device's next token while it's in, as it was `now`. A server gives one to a device that's
    /// someone's. One that can't be reached, as where the token this has ended, is asked at the network's address,
    /// which also says whether the device is nobody's now (`admit`). Gives how long until it asks again.
    async fn renew(&self, now: &State) -> Duration {
        let Some(mut config) = self.config() else { return AGAIN };
        // No server takes a token that has ended, so that's asked at the address straight away.
        let given = match config.ends() > SystemTime::now() {
            // In the background (`rpc::background`), so a sleeping Cloudflare server isn't woken for a device's own renewal.
            true => self.request("one/token", json!({"build": device_info(self.terminal()), "_meta": {"background": true}})).await.ok(),
            false => None,
        };
        // At the address in the background too: while the network sleeps, its relay is down, so a token is no use until
        // something wakes it, and then this asks again within a minute (PTC, 5 Dec: each device's renewal every half an
        // hour woke it at the address within a minute of each sleep). One that has ended is asked for the same way.
        let Some(given) = given else { return self.admit(now, None, true).await };
        let _one = self.admitting.lock().await;
        let renewed = async {
            config.store_token(&given, &self.home)?;
            self.relink(&config).await
        };
        match renewed.await {
            Ok(()) => {
                self.rewatch().await;
                config.left()
            }
            Err(_) => AGAIN,
        }
    }

    /// Makes the run's endpoint again to show the token `config` now has, since iroh shows a relay the token an
    /// endpoint was made with. The new one has a key of its own too, as the old one is still there. The old endpoint
    /// stays until the next renewal, so what was asked over it finishes, and what's asked from now on is asked from
    /// the new one, whose run the device now attests to. The one it replaced goes now: a device renews each time it's
    /// back online, and one going offline and back every few seconds (Andre's Mac, 2 Dec) kept every endpoint it
    /// made, with their sockets, until it could open no more files.
    async fn relink(&self, config: &NetworkConfig) -> Result<()> {
        let token = config.token.clone().context("this device was given no token")?;
        let network = Network { address: config.address.clone(), token };
        let new = Link::run(&self.key, Some(network), config.who.clone(), !self.tools.is_empty()).await?;
        accept(new.endpoint.clone(), self.me.clone());
        if self.asleep.load(Ordering::Relaxed) {
            new.stop_relay().await;
        }
        let old = std::mem::replace(&mut *self.link.write().expect("no renewal panics"), new).endpoint;
        self.relinked.notify_one();
        self.reach.lock().await.open = None;
        if let Some(before) = self.retired.lock().expect("no renewal panics").replace(old) {
            tokio::spawn(async move { before.close().await });
        }
        Ok(())
    }

    /// Says again that this client is watching, if it is, as servers reach it where its run now is (`relink`).
    async fn rewatch(&self) {
        if self.watching.load(Ordering::Relaxed) {
            self.watch(true).await;
        }
    }

    /// Whose device this is, while it's in its network: the user it signed in as.
    pub fn who(&self) -> Option<String> {
        if !matches!(*self.state.borrow(), State::SignedIn { .. }) {
            return None;
        }
        self.link().who
    }
}
