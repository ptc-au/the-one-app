//! How a client reaches servers and is reached by them: its endpoint, its connection to a server (`Reached`), which
//! servers act for its user, and what a server says or asks over a connection it opens.

use std::fs;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use futures_util::{FutureExt, StreamExt};
use futures_util::future::join_all;
use futures_util::stream::FuturesUnordered;
use iroh::endpoint::{QuicTransportConfig, ReadError, RecvStream, RelayMode, VarInt, presets};
use iroh::{Endpoint, EndpointAddr, EndpointId, NetReportConfig, RelayConfig, SecretKey, TransportAddr};
use serde_json::{Value, json};
use tokio::sync::broadcast;
use tokio::time::{sleep, timeout};

use crate::{Changed, Client, DeviceTools, Subscription, auth, hex, signed, auth::Network, rpc::unanswered, state::State, status::{Status, code}};

/// What servers and clients speak.
pub const ALPN: &[u8] = b"one/mcp/1";

/// The most one message may carry: an app's files fit.
pub const LIMIT: usize = 64 << 20;

/// How long reaching a server may take: long enough for a phone to find the relay and be let in, and for a first
/// packet that's lost to be sent again.
pub const CONNECT: Duration = Duration::from_secs(3);

/// How often a server running what it was asked says so, as MCP's progress notifications, on the request's stream.
pub const THERE: Duration = Duration::from_secs(1);

/// What a server ends a stream with when it doesn't answer what was asked on it: `REFUSED` where it took nothing of
/// it, as one that's stopping takes nothing new, and `STOPPED` where it went away after it took it, so it may have
/// done it.
pub const REFUSED: VarInt = VarInt::from_u32(1);

pub const STOPPED: VarInt = VarInt::from_u32(2);

/// How long a connection that's asked nothing stays open. An open connection keeps track of which of its paths
/// answer, and what's asked next goes over one that does; a new one starts on the paths iroh remembers for that server
/// (`Reached::connect`), which it forgets only a minute after the last connection to it closed, and one of those may
/// have stopped answering one way since. So a connection lasts that long too, and a server asked something at least
/// once a minute is always asked over one that knows.
const IDLE: Duration = Duration::from_secs(60);

/// An endpoint holding `key`. It reaches others, and is reached, by key: straight to the addresses it's told and the
/// ones it finds, and otherwise through the relay at its network's address, which is also the only thing it times.
/// With no other relay and no address lookup, nothing about a network goes to anyone outside it. A network on one
/// machine has no address, and so no relay. It listens on `port`, or on any that's free with `0`. A server's NIF
/// binds this same endpoint.
pub async fn endpoint(key: SecretKey, network: Option<&Network>, port: u16) -> Result<Endpoint> {
    let mut probes = NetReportConfig::minimal();
    let relay = match network {
        Some(Network { address, token }) => {
            let address = address.parse().with_context(|| format!("{address} isn't a network's address"))?;
            // iroh takes the relay it timed as its own, so with none timed it would have none.
            probes.https_probes = true;
            RelayMode::Custom(RelayConfig::new(address, None).with_auth_token(token).into())
        }
        None => RelayMode::Disabled,
    };
    Endpoint::builder(presets::Minimal)
        .secret_key(key)
        .alpns(vec![ALPN.to_vec()])
        // How soon a server that went away is found out is iroh's: a QUIC keep-alive every 5 s on the connection and
        // each of its paths, a path given up for another (the relay, where that's all there is) once nothing arrived
        // over it for 15 s, and the connection once nothing did for 30 s, QUIC's usual idle timeout. Ours were 1 s,
        // 2 s and 4 s, and a Mac too busy to read its sockets that often (2 Dec, load 27) dropped a server that
        // answered in 227 ms. A call whose server stopped answering is asked of another meanwhile (`rpc::HEDGE`).
        // The relay's WebSocket is pinged both ways every 15 to 20 s (iroh-relay's `PING_INTERVAL`), so neither is
        // idle long enough for a network that silently drops a flow idle for 25 s (Andre's home router over IPv6,
        // 4 Dec, which no doc says and none rules out) to drop it.
        .transport_config(
            QuicTransportConfig::builder()
                // The Android emulator's network drops a batch of UDP datagrams sent as one (GSO) without an error, so
                // a direct path there passes its handshake and pings but no answer of any size: a phone's datagrams
                // go one at a time, which its radio's speed doesn't notice.
                .enable_segmentation_offload(!cfg!(target_os = "android"))
                .build(),
        )
        .relay_mode(relay)
        .net_report_config(probes)
        .bind_addr(SocketAddr::from((Ipv4Addr::UNSPECIFIED, port)))?
        .bind()
        .await
        .context("couldn't open a socket")
}

/// Where `endpoint` is reached, as another is told it: its key, the machine's addresses on its networks, and the
/// relay at its network's address, which it's told now, before the endpoint has connected there. With no network,
/// whatever reaches it is on this machine, by its loopback address. With one, it isn't told that: on another machine
/// that's another machine's.
pub fn address(endpoint: &Endpoint, network: Option<&Network>) -> Result<EndpointAddr> {
    match network {
        Some(Network { address: at, .. }) => {
            Ok(endpoint.addr().with_relay_url(at.parse().with_context(|| format!("{at} isn't an address"))?))
        }
        None => {
            let here = endpoint.bound_sockets().into_iter().filter(SocketAddr::is_ipv4);
            Ok(here.fold(endpoint.addr(), |address, socket| {
                address.with_ip_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, socket.port())))
            }))
        }
    }
}

/// Why a server didn't answer what it was asked.
#[derive(Debug, PartialEq)]
pub enum RequestError {
    /// It couldn't be reached, so it was asked nothing.
    Unreachable,
    /// It stopped answering after it was asked, so it may have done what was asked.
    Stopped,
}

/// An open connection to a server, and when the server last answered on it. A client asks a server over one, and a
/// server asks another the same way. `gone` is whether the server was found not to be there, or to be going: it
/// stopped answering, or refused what it was asked, so nothing more is asked over it.
pub struct Reached {
    connection: iroh::endpoint::Connection,
    /// The run's attestation for the endpoint it was made from (`Link`), which what's asked over it says: a run made
    /// again (`relink`) has another, which a server checks against the connection's key, so one said over a connection
    /// of the run before has the server find the device nobody's.
    pub(crate) attestation: String,
    received: Arc<std::sync::Mutex<Instant>>,
    asking: Arc<AtomicUsize>,
    /// Held while its client watches over it, which keeps it from being `IDLE`: the app's next call is asked over it
    /// at once, not after a new connection's handshake and watch (Surface and iPhone, 3 Dec: 0.7 s to 2 s a call).
    watched: std::sync::Mutex<Option<Asking>>,
    /// While its client watches and its server hasn't yet answered being told so (`Client::watching_over`), the tools
    /// called over it, which are read again once it has.
    unwatched: std::sync::Mutex<Option<std::collections::BTreeSet<String>>>,
    gone: AtomicBool,
}

/// One message being asked over a connection, for as long as it's held: a connection that's asking isn't idle.
struct Asking(Arc<AtomicUsize>);

impl Asking {
    fn new(asking: &Arc<AtomicUsize>) -> Self {
        asking.fetch_add(1, Ordering::Relaxed);
        Self(asking.clone())
    }
}

impl Drop for Asking {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Why a server wasn't reached.
#[derive(Debug)]
pub enum Unreached {
    /// Nothing answered within that long.
    TimedOut(Duration),
    /// The connection failed, as QUIC or iroh says.
    Failed(String),
}

impl std::fmt::Display for Unreached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TimedOut(within) => write!(f, "nothing answered within {} ms", within.as_millis()),
            Self::Failed(why) => write!(f, "{why}"),
        }
    }
}

/// How `endpoint` reaches the relay at its network's address now: `connected`, or not with the last error, or `none`
/// with no network. Without it, a server that can't be reached directly isn't reached at all.
pub fn relay(endpoint: &Endpoint) -> String {
    use iroh::Watcher;
    let statuses = endpoint.home_relay_status().get();
    if statuses.is_empty() {
        return "none".into();
    }
    let said = statuses.iter().map(|status| match (status.is_connected(), status.last_error()) {
        (true, _) => "connected".to_string(),
        (false, Some(error)) => format!("not connected: {error:#}"),
        (false, None) => "not connected yet".to_string(),
    });
    said.collect::<Vec<_>>().join("; ")
}

impl Reached {
    /// Connects to the server at `address`, or says why not if it doesn't answer `within` that long.
    ///
    /// While this endpoint is connected to its relay, a server is connected to through the relay alone, and iroh
    /// moves the connection onto a direct path once one answers both ways (its hole punching), as Tailscale starts on
    /// DERP and ICE sends only over a pair that answered. Given the server's own addresses too, iroh sends its first
    /// packets over all of them at once, and the server answers only where the first of those arrived: a path that's
    /// open one way only, as a firewall or a Mac's local network privacy leaves one, took every connection down with
    /// it, the relay unused. A path that opened is remembered, and the next connection to that server starts on it;
    /// one that stopped answering one way since is tried until iroh forgets it, a minute after the last connection to
    /// that server closed. Without the relay, its own addresses are all there is to try.
    pub async fn connect(endpoint: &Endpoint, address: EndpointAddr, within: Duration) -> Result<Self, Unreached> {
        use iroh::Watcher;
        let relayed = endpoint.home_relay_status().get().iter().any(|status| status.is_connected());
        let relay = address.relay_urls().next().filter(|_| relayed).cloned();
        let address = match relay {
            Some(relay) => EndpointAddr::new(address.id).with_relay_url(relay),
            None => address,
        };
        let connection = match timeout(within, endpoint.connect(address, ALPN)).await {
            Err(_) => return Err(Unreached::TimedOut(within)),
            Ok(Err(error)) => return Err(Unreached::Failed(format!("{error:#}"))),
            Ok(Ok(connection)) => connection,
        };
        let received = Arc::new(std::sync::Mutex::new(Instant::now()));
        let asking = Arc::new(AtomicUsize::new(0));
        let (open, last, busy) = (connection.clone(), received.clone(), asking.clone());
        tokio::spawn(async move {
            while open.close_reason().is_none() {
                let idle = last.lock().expect("no ask panics").elapsed();
                match IDLE.checked_sub(idle) {
                    Some(left) => sleep(left).await,
                    None if busy.load(Ordering::Relaxed) > 0 => sleep(IDLE).await,
                    None => open.close(0u32.into(), b"idle"),
                }
            }
        });
        Ok(Self { connection, received, asking, watched: Default::default(), unwatched: Default::default(), gone: AtomicBool::new(false), attestation: String::new() })
    }

    pub fn connection(&self) -> &iroh::endpoint::Connection {
        &self.connection
    }

    /// How the connection reaches its server now: `direct`, or through a `relay`.
    pub fn path(&self) -> &'static str {
        match self.connection.paths().iter().find(|path| path.is_selected()) {
            Some(path) if path.is_relay() => "relay",
            Some(_) => "direct",
            None => "none",
        }
    }

    /// `request` as it's asked over this connection, saying the attestation of the run whose endpoint made it. A run
    /// made again (`relink`, as each run is as it starts and as it's back online) has another, which a server checks
    /// against the connection's key: a request said before then and asked over a connection of the new run, as one
    /// hedged to another server is, had the server find the device nobody's (20 and 21 Nov, as servers restarted).
    /// A server's connection has none. A tool called before its server has heard its client watching is kept, to read
    /// again once it has (`unwatched`).
    pub(crate) fn said(&self, request: &Value) -> Vec<u8> {
        if let (Some(unwatched), Some(tool)) = (self.unwatched.lock().expect("no ask panics").as_mut(), request["params"]["name"].as_str().filter(|_| request["method"] == "tools/call")) {
            unwatched.insert(tool.to_owned());
        }
        if self.attestation.is_empty() {
            return request.to_string().into_bytes();
        }
        let mut request = request.clone();
        request["params"]["_meta"]["attestation"] = json!(self.attestation);
        request.to_string().into_bytes()
    }

    /// Whether the connection is still one to ask over: it hasn't closed, and its server hasn't been found gone.
    pub fn open(&self) -> bool {
        self.connection.close_reason().is_none() && !self.gone()
    }

    /// Whether the server didn't say it was there when it was asked over this connection.
    pub fn gone(&self) -> bool {
        self.gone.load(Ordering::Relaxed)
    }

    /// Asks the server one message, and gives its answer, handing `notified` each notification the server sends
    /// about it first, as MCP has a server send them before its response: one a line, with the response last. One
    /// running a request that carries a `progressToken` sends a progress notification every `THERE` while it runs,
    /// which keeps the connection from being `IDLE` however long it takes. One whose connection closes, as QUIC's
    /// idle timeout closes it once the server goes silent, or that ends the stream without an answer, is gone: what's
    /// asked over this connection from now on is asked elsewhere, while what was asked already is still answered.
    pub async fn ask(&self, message: &[u8], mut notified: impl FnMut(&[u8])) -> Result<Vec<u8>, RequestError> {
        if !self.open() {
            return Err(RequestError::Unreachable);
        }
        let _asking = Asking::new(&self.asking);
        let mut receive = self.send(message).await.ok_or(RequestError::Unreachable)?;
        let (mut read, mut scanned) = (Vec::new(), 0);
        loop {
            let chunk = receive.read_chunk(LIMIT).await.map_err(|unanswered| {
                self.gone.store(true, Ordering::Relaxed);
                match unanswered {
                    ReadError::Reset(REFUSED) => RequestError::Unreachable,
                    _ => RequestError::Stopped,
                }
            })?;
            *self.received.lock().expect("no ask panics") = Instant::now();
            let Some(chunk) = chunk else { return Ok(read) };
            if read.len() + chunk.len() > LIMIT {
                self.gone.store(true, Ordering::Relaxed);
                return Err(RequestError::Stopped);
            }
            read.extend_from_slice(&chunk);
            // A response is JSON on one line, so whatever ends in a newline before it is a notification.
            while let Some(end) = read[scanned..].iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = read.drain(..=scanned + end).collect();
                notified(&line[..line.len() - 1]);
                scanned = 0;
            }
            scanned = read.len();
        }
    }

    async fn send(&self, message: &[u8]) -> Option<RecvStream> {
        let (mut send, receive) = self.connection.open_bi().await.ok()?;
        send.write_all(message).await.ok()?;
        send.finish().ok()?;
        Some(receive)
    }
}

/// The connection to a server, once one is open, and when trying to open one last failed.
#[derive(Default)]
pub(crate) struct Reach {
    pub(crate) open: Option<Arc<Reached>>,
    failed: Option<Instant>,
}

/// A client's endpoint, and its network: the network's address, if it has one, where the client asks which servers
/// act for its user, with the token it shows there. A network on one machine has none, and whatever starts it tells
/// the client where its servers are, in `servers`. `who` is whose device this is, once it's someone's: the user it
/// signed in as.
///
/// The endpoint is this run's, with a key of its own that's made with it and kept nowhere, and `attestation` is the
/// device's word for that key: its signature of `one/run/1`, a line, and the key. A device runs many clients at
/// once, the app, each agent's MCP and every command, and iroh reaches one endpoint by a key, as the relay does: two
/// with one key take each other's place there, and neither is answered. So each run is its own endpoint, and what it
/// shows the relay and says to a server names the device it runs for, with the attestation (`Network::shown`, `say`).
/// The presigner at the address and a server check it (`core/edge/presigner`, `OneCore.User`).
#[derive(Clone)]
pub(crate) struct Link {
    pub(crate) endpoint: Endpoint,
    network: Option<Network>,
    pub(crate) who: Option<String>,
    pub(crate) attestation: String,
    /// The relay at the network's address as this run connects to it, which `stop_relay` and `start_relay` take from the
    /// endpoint and give it back.
    relay: Option<(iroh::RelayUrl, Arc<RelayConfig>)>,
}

impl Link {
    /// A new run's link for the device with the key `device`, on its `network`, which says whether the run answers the
    /// device's own `tools` (`Network::shown`).
    pub(crate) async fn run(device: &SecretKey, network: Option<Network>, who: Option<String>, tools: bool) -> Result<Self> {
        let key = SecretKey::generate();
        let attestation = hex(&device.sign(format!("one/run/1\n{}", key.public()).as_bytes()).to_bytes());
        let shown = network.as_ref().map(|network| network.shown(device, &attestation, tools));
        let endpoint = endpoint(key, shown.as_ref(), 0).await?;
        let relay = shown
            .map(|Network { address, token }| {
                let url: iroh::RelayUrl = address.parse().with_context(|| format!("{address} isn't a network's address"))?;
                anyhow::Ok((url.clone(), Arc::new(RelayConfig::new(url, None).with_auth_token(token))))
            })
            .transpose()?;
        Ok(Self { endpoint, network, who, attestation, relay })
    }

    /// Stops this run's connection to the relay, and the probes of how far away it is, which iroh makes again and again
    /// while it can't connect: a sleeping network's relay isn't there (`Client::sleeping`).
    pub(crate) async fn stop_relay(&self) {
        if let Some((url, _)) = &self.relay {
            self.endpoint.remove_relay(url).await;
        }
    }

    /// Connects to the relay again (`stop_relay`).
    pub(crate) async fn start_relay(&self) {
        if let Some((url, config)) = &self.relay {
            self.endpoint.insert_relay(url.clone(), config.clone()).await;
        }
    }
}

/// Keeps where the server at the other end of `connection` is reached straight, each time that's the path taken.
async fn straight(client: std::sync::Weak<Client>, connection: iroh::endpoint::Connection) {
    let server = connection.remote_id();
    let mut paths = connection.paths_stream();
    while let Some(paths) = paths.next().await {
        let selected = paths.iter().find(|path| path.is_selected()).map(|path| path.remote_addr().clone());
        match (client.upgrade(), selected) {
            (Some(client), Some(TransportAddr::Ip(addr))) => client.reached_straight(server, addr),
            (Some(_), _) => {}
            (None, _) => return,
        }
    }
}

/// What a client tells a server to be told what changes, at the `address` it gives, or with none, no longer.
const WATCH: &str = "notifications/one/watch";

/// What the servers the presigner listed are kept as.
const SERVERS: &str = "presigner/servers";

/// A server with something to say or ask connects to this client to say it, at `endpoint`, until it closes. Only one
/// of the network's own reaches a client, and all it can make one do is ask again, or call a tool of the device's own,
/// which only one acting for the device's person may (`Client::answer`).
pub(crate) fn accept(endpoint: Endpoint, client: std::sync::Weak<Client>) {
    tokio::spawn(async move {
        while let Some(incoming) = endpoint.accept().await {
            let client = client.clone();
            tokio::spawn(async move {
                let Ok(connection) = incoming.await else { return };
                let Some(notifications) = client.upgrade().map(|client| client.notifications.clone()) else { return };
                tokio::spawn(answer(client, connection.clone()));
                receive_notifications(connection, notifications).await
            });
        }
    });
}

/// Answers what a server asks this client over `connection`, each message on a stream of its own, as a server answers
/// a client (`Client::answer`), until the connection ends. An empty message only asks whether it's there.
async fn answer(client: std::sync::Weak<Client>, connection: iroh::endpoint::Connection) {
    let from = connection.remote_id();
    while let Ok((mut send, mut receive)) = connection.accept_bi().await {
        let client = client.clone();
        tokio::spawn(async move {
            let Ok(message) = receive.read_to_end(LIMIT).await else { return };
            let Some(client) = client.upgrade().filter(|_| !message.is_empty()) else { return drop(send.finish()) };
            let response = client.answer(from, &message).await.to_string();
            if send.write_all(response.as_bytes()).await.is_ok() {
                let _ = send.finish();
            }
        });
    }
}

/// Tells whoever `connection` is to one message, on a stream of its own, which isn't answered. Gives whether it
/// was sent.
pub async fn notify(connection: &iroh::endpoint::Connection, message: &[u8]) -> bool {
    let sent = async {
        let mut send = connection.open_uni().await.ok()?;
        send.write_all(message).await.ok()?;
        send.finish().ok()
    };
    sent.await.is_some()
}

/// Passes on what a server tells this client over `connection`, until the connection ends.
async fn receive_notifications(connection: iroh::endpoint::Connection, notifications: broadcast::Sender<(String, Value)>) {
    let server = connection.remote_id().to_string();
    while let Ok(mut receive) = connection.accept_uni().await {
        let server = server.clone();
        let notifications = notifications.clone();
        tokio::spawn(async move {
            let Ok(message) = receive.read_to_end(LIMIT).await else { return };
            if let Ok(message) = serde_json::from_slice(&message) {
                // With nobody listening, as in the CLI, it's dropped.
                let _ = notifications.send((server, message));
            }
        });
    }
}

/// How long this device goes by its person's apps as the edge listed them, and how soon it asks again for a signer
/// that isn't among them, as one just let in isn't.
const THEIRS: Duration = Duration::from_secs(60);
const THEIRS_AGAIN: Duration = Duration::from_secs(10);

/// How long a call this device did is answered with what it was, if a server asks it again (`Client::answer`).
const DONE: Duration = Duration::from_secs(120);

/// Whether `signature` (hex) is `by`'s (hex) over `message`.
fn verified(by: &str, message: &str, signature: &str) -> bool {
    let (Ok(by), Some(signature)) = (by.parse::<iroh::PublicKey>(), data_encoding::HEXLOWER.decode(signature.as_bytes()).ok().and_then(|bytes| <[u8; 64]>::try_from(bytes).ok())) else {
        return false;
    };
    by.verify(message.as_bytes(), &iroh::Signature::from_bytes(&signature)).is_ok()
}

impl Client {
    pub(crate) fn link(&self) -> Link {
        self.link.read().expect("no renewal panics").clone()
    }

    /// Says whether this client is to hear what changes, as the app does while it runs, to every server acting for
    /// its user. While it is, each tells it when something changed, and keeps telling it once it starts again. A
    /// server that isn't up now is told when it's next asked anything, and one that isn't told the app has gone
    /// finds out when it next has something to say. It's said again where a server may not know it: from this run's
    /// next endpoint (`relink`), and once a server answers again after none did, as one that's new may not have heard.
    pub async fn watch(&self, watching: bool) {
        self.watching.store(watching, Ordering::Relaxed);
        if !watching && let Some(open) = self.reach.lock().await.open.as_ref() {
            open.watched.lock().expect("no ask panics").take();
        }
        if !matches!(*self.state.borrow(), State::SignedIn { .. }) {
            return;
        }
        let Ok(Some(servers)) = self.servers(false).await else { return };
        let watches = servers.into_iter().map(|server| async move {
            let Some(open) = self.connect(server).await else { return };
            if watching {
                self.watching_over(&open).await;
            } else {
                let mut unwatch = json!({"jsonrpc": "2.0", "method": WATCH, "params": {}});
                self.say(&mut unwatch);
                let _ = open.ask(&open.said(&unwatch), |_| {}).await;
            }
        });
        join_all(watches).await;
    }

    /// Tells every server what its views read now (`watched`), as it watches, if that's changed, so each tells it only of
    /// what they read; what's newly read is asked again once every server has answered, as `watched` says why.
    pub(crate) fn reading(&self) {
        let views: Vec<_> = {
            let mut views = self.views.lock().expect("no view panics");
            views.retain(|view| view.strong_count() > 0);
            views.iter().filter_map(std::sync::Weak::upgrade).collect()
        };
        let reads = views.iter().flat_map(|view| view.tools()).collect();
        let Some((round, _)) = self.watched.lock().expect("no view panics").reading(reads) else { return };
        let Some(client) = self.me.upgrade() else { return };
        if !self.watching.load(Ordering::Relaxed) {
            client.watched.lock().expect("no view panics").answered(round);
            return;
        }
        self.runtime.spawn(async move {
            client.watch(true).await;
            let newly: Vec<String> = client.watched.lock().expect("no view panics").answered(round).into_iter().collect();
            if !newly.is_empty() {
                client.read_again(Changed::Tools(newly)).await;
            }
        });
    }

    /// The views this client answers, each as it's made, whose reads it says to its servers (`reading`).
    pub(crate) fn viewed(&self, view: &Arc<Subscription>) {
        self.views.lock().expect("no view panics").push(Arc::downgrade(view));
    }

    /// Connects to `server`, and hears what it tells and asks this client over the connection.
    async fn connect(&self, server: EndpointAddr) -> Option<Reached> {
        let link = self.link();
        let mut open = Reached::connect(&link.endpoint, server, CONNECT).await.ok()?;
        open.attestation = link.attestation.clone();
        tokio::spawn(receive_notifications(open.connection().clone(), self.notifications.clone()));
        tokio::spawn(answer(self.me.clone(), open.connection().clone()));
        tokio::spawn(straight(self.me.clone(), open.connection().clone()));
        Some(open)
    }

    /// A connection made to ask over (`reached`, `elsewhere`), asked over at once: if this client is watching, its
    /// server is told so beside what's asked, not before it, which held every call of a client that had just started
    /// 1.1 to 1.3 s (the app, 3 Dec). Once it has heard, what this client told it it reads, and what was asked over
    /// it meanwhile, is read again, as a client subscribes again and then reads: a server that restarted had forgotten
    /// this client, and told it nothing changed until then (`checks/watch.rs`). A client that has only just started
    /// reads nothing yet, so it has nothing to read again.
    fn opened(&self, open: Reached) -> Arc<Reached> {
        let open = Arc::new(open);
        if self.watching.load(Ordering::Relaxed) {
            *open.unwatched.lock().expect("no ask panics") = Some(Default::default());
            let (client, watched) = (self.me.clone(), open.clone());
            tokio::spawn(async move {
                let Some(client) = client.upgrade() else { return };
                let tools = client.watching_over(&watched).await;
                if !tools.is_empty() {
                    client.read_again(Changed::Tools(tools.into_iter().collect())).await;
                }
            });
        }
        open
    }

    /// Tells the server at the other end of `open` that this client is watching, with where a server reaches it, the
    /// device it runs for, and what it reads. → what it told it it reads, with the tools called over it before the
    /// server answered (`unwatched`), or nothing where it didn't answer.
    async fn watching_over(&self, open: &Reached) -> std::collections::BTreeSet<String> {
        let link = self.link();
        // Where it says a server reaches it is its network's relay, so it says so once it's there, as a client that
        // has only just opened, as one a push woke, isn't yet.
        if link.network.is_some() {
            let _ = tokio::time::timeout(CONNECT, link.endpoint.online()).await;
        }
        let reads = self.watched.lock().expect("no view panics").reads().clone();
        let said = async {
            let here = address(&link.endpoint, link.network.as_ref()).ok()?;
            // What it's called and runs on, which the runtime's servers list a device by (`env.DEVICES.list`).
            let params = json!({"address": here, "reads": &reads, "name": crate::name(), "os": std::env::consts::OS});
            let mut watch = json!({"jsonrpc": "2.0", "method": WATCH, "params": params});
            self.say(&mut watch);
            open.ask(&open.said(&watch), |_| {}).await.ok()
        };
        let said = said.await;
        let unwatched = open.unwatched.lock().expect("no ask panics").take().unwrap_or_default();
        if said.is_none() {
            return Default::default();
        }
        if self.watching.load(Ordering::Relaxed) {
            *open.watched.lock().expect("no ask panics") = Some(Asking::new(&open.asking));
        }
        reads.into_iter().chain(unwatched).collect()
    }

    /// Has every view ask again for what `changed` covers.
    async fn read_again(&self, changed: Changed) {
        let views: Vec<_> = self.views.lock().expect("no view panics").iter().filter_map(std::sync::Weak::upgrade).collect();
        for view in views {
            view.refresh(&changed).await;
        }
    }

    /// What this device answers a server that asked it `message`, `from` being the server's key: a call of a tool of
    /// the device's own (`DeviceTools`), as MCP's `tools/call`, from a server acting for this device's person. Anyone
    /// else of the network is refused, as is anything else.
    async fn answer(&self, from: EndpointId, message: &[u8]) -> Value {
        let request: Value = serde_json::from_slice(message).unwrap_or_default();
        let error = |code: i64, message: String| json!({"jsonrpc": "2.0", "id": request["id"], "error": {"code": code, "message": message}});
        let ours = matches!(self.servers(false).await, Ok(Some(servers)) if servers.iter().any(|server| server.id == from));
        if !ours {
            let refused = Status::new(code::PERMISSION_DENIED, "NOT_A_SERVER_OF_THIS_DEVICE", "Only a server acting for this device's person asks it");
            return json!({"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32000, "message": refused.message, "data": refused}});
        }
        let name = request["params"]["name"].as_str().unwrap_or_default();
        let meta = &request["params"]["_meta"];
        let found = self.tools.iter().find_map(|tools| Some((tools, tools.tool(name, meta)?)));
        let Some((tools, tool)) = found.filter(|_| request["method"] == "tools/call") else {
            return error(-32601, format!("This device has no {} {name}", request["method"].as_str().unwrap_or("method")));
        };
        let arguments = request["params"]["arguments"].clone();
        let refuse = |refused: signed::Refused| {
            let refused = Status::new(code::PERMISSION_DENIED, "NOT_ASKED_BY_ITS_PERSON", format!("This device didn't do {name}: {}", refused.why()));
            json!({"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32000, "message": refused.message, "data": refused}})
        };
        let (claim, signed) = match self.vouched(tools.as_ref(), tool, name, &arguments, &request["params"]["_meta"]["one/signed"]).await {
            Ok(vouched) => vouched,
            Err(refused) => return refuse(refused),
        };
        // Its server says how long its caller waits (`_meta.timeout`, as gRPC propagates a deadline): what isn't done by
        // then is dropped, as nobody's waiting for it, and a program's queue moves on (`stdio::Server`).
        let waits = request["params"]["_meta"]["timeout"].as_u64();
        let (tools, tool) = (tools.clone(), tool.to_owned());
        let called = async move {
            let called = tools.call_for(&tool, arguments, signed);
            let called = match waits {
                Some(waits) => tokio::time::timeout(Duration::from_millis(waits), called).await.unwrap_or_else(|_| {
                    Err(anyhow::anyhow!("It wasn't done within the {} ms its caller waits, so it was dropped.", waits))
                }),
                None => called.await,
            };
            match called {
                Ok(result) => result,
                Err(why) => json!({"content": [{"type": "text", "text": format!("{why:#}")}], "isError": true}),
            }
        };
        let result = match claim {
            None => called.await,
            // A call asked again, as a request is hedged to another server (`rpc::HEDGE`), is answered what it was the
            // first time, while that's kept, and done once.
            Some(claim) => {
                let doing = {
                    let mut done = self.done.lock().expect("no answer panics");
                    done.retain(|_, (_, at)| at.elapsed() < DONE);
                    match done.get(&claim) {
                        Some((doing, _)) => Some(doing.clone()),
                        None if !self.claim(&claim) => None,
                        None => {
                            let doing = called.boxed().shared();
                            done.insert(claim, (doing.clone(), Instant::now()));
                            Some(doing)
                        }
                    }
                };
                match doing {
                    Some(doing) => doing.await,
                    None => {
                        self.report(json!({"name": "one.client.unvouched", "attributes": {"one.tool": name, "one.why": signed::Refused::Replayed.why()}}));
                        return refuse(signed::Refused::Replayed);
                    }
                }
            }
        };
        json!({"jsonrpc": "2.0", "id": request["id"], "result": result})
    }

    /// Whether this device does what a server asks it, `tool` of `tools` (`name` as the network names it) with
    /// `arguments`, for whoever `signed` says asked (`crate::signed`), and what it claims to do it, with the call they
    /// signed: what its person didn't
    /// ask for from a device of theirs, and no grant of theirs covers, is refused and said to Telemetry. A network being
    /// built has no edge to list its person's devices, so there it's done as its server asks.
    async fn vouched(&self, tools: &dyn DeviceTools, tool: &str, name: &str, arguments: &Value, signed: &Value) -> Result<(Option<String>, Option<signed::Call>), signed::Refused> {
        let asked = signed::asked(signed, verified);
        let called = |asked| match asked {
            signed::Asked::Signed { call, .. } => Some(call),
            _ => None,
        };
        if self.link().network.is_none() {
            return Ok((None, called(asked)));
        }
        let (by, allows) = match &asked {
            signed::Asked::Signed { by, call } => (Some(by.as_str()), tools.allows(tool, arguments, call)),
            _ => (None, false),
        };
        let theirs = self.theirs(by).await;
        let me = self.key.public().to_string();
        let refused = match signed::decide(auth::now(), &me, theirs.as_ref(), name, arguments, &asked, allows) {
            signed::Verdict::Asked { claim, .. } => return Ok((Some(claim), called(asked))),
            signed::Verdict::Granted(_) | signed::Verdict::About => return Ok((None, None)),
            signed::Verdict::Refused(refused) => refused,
        };
        self.report(json!({"name": "one.client.unvouched", "attributes": {"one.tool": name, "one.why": refused.why()}}));
        Err(refused)
    }

    /// This device's person's apps and grants, as the network's edge lists them: what it listed last, or asked again
    /// once that's a minute old, or `by` isn't among them, or it listed nothing, and it was asked ten seconds ago. `None` where nobody lists them, as in
    /// a network being built, or for a device that's nobody's.
    async fn theirs(&self, by: Option<&str>) -> Option<signed::Theirs> {
        let network = self.link().network?;
        let mut kept = self.theirs.lock().await;
        let again = kept.as_ref().is_none_or(|(theirs, listed, asked)| {
            asked.elapsed() > THEIRS_AGAIN && (listed.elapsed() > THEIRS || theirs.as_ref().is_none_or(|theirs| by.is_some_and(|by| !theirs.devices.contains(by))))
        });
        if again {
            match network.mine(&self.key).await {
                Ok(theirs) => *kept = Some((theirs, Instant::now(), Instant::now())),
                // What it listed last stands until the edge answers, which it's asked again in ten seconds, not for
                // every call meanwhile.
                Err(why) => {
                    self.report(json!({"name": "one.client.theirs", "error": format!("{why:#}")}));
                    match &mut *kept {
                        Some((_, _, asked)) => *asked = Instant::now(),
                        None => *kept = Some((None, Instant::now(), Instant::now())),
                    }
                }
            }
        }
        kept.as_ref().and_then(|(theirs, _, _)| theirs.clone())
    }

    /// Claims `claim` for the request doing it now (`signed::Verdict::Asked`): whether none had, in this device's home,
    /// which every run of it shares, so a request done by one run is done by no other. Claims go once they're stale.
    fn claim(&self, claim: &str) -> bool {
        let folder = self.home.join("signed");
        let _ = fs::create_dir_all(&folder);
        static PRUNED: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
        let mut pruned = PRUNED.lock().expect("no claim panics");
        if pruned.is_none_or(|at| at.elapsed() > Duration::from_secs(60)) {
            *pruned = Some(Instant::now());
            let stale = std::time::SystemTime::now() - Duration::from_millis(2 * signed::FRESH);
            for entry in fs::read_dir(&folder).into_iter().flatten().flatten() {
                if entry.metadata().and_then(|meta| meta.modified()).is_ok_and(|at| at < stale) {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        let file = folder.join(crate::hex(&<sha2::Sha256 as sha2::Digest>::digest(claim.as_bytes())));
        match fs::OpenOptions::new().write(true).create_new(true).open(&file) {
            Ok(_) => true,
            Err(why) if why.kind() == std::io::ErrorKind::AlreadyExists => false,
            // A home it can't write in can't tell, and it isn't the request's doing.
            Err(why) => {
                self.report(json!({"name": "one.client.claim", "error": format!("{why:#}")}));
                true
            }
        }
    }

    /// Whether this device is offline, as far as it can tell: its network has a relay at its address, and it isn't
    /// connected to it, as a phone with no signal or an app iOS held in the background isn't. Nothing could have
    /// answered it then, so what wasn't answered meanwhile is the device's being offline, not a failure of its
    /// network's. A network being built has no relay, so there it can't tell.
    pub(crate) fn offline(&self) -> bool {
        use iroh::Watcher;
        let link = self.link();
        link.network.is_some() && !link.endpoint.home_relay_status().get().iter().any(|relay| relay.is_connected())
    }

    /// The connection to a server, made when there's none open: to whichever of the servers acting for this client's
    /// user answers first. Which they are is what the client kept from when it last asked, and what it's told when
    /// it asks now if none of those answers.
    pub(crate) async fn reached(&self) -> Result<Arc<Reached>> {
        let started = Instant::now();
        let mut reach = self.reach.lock().await;
        if let Some(open) = reach.open.as_ref().filter(|open| open.open()) {
            return Ok(open.clone());
        }
        reach.open = None;
        // Many asks at once share one try: no server answered while this one waited its turn.
        if reach.failed.is_some_and(|failed| failed > started) {
            return Err(unanswered().into())
        }
        let mut tried = None;
        for now in [false, true] {
            let Some(servers) = self.servers(now).await? else { continue };
            if tried.as_ref() == Some(&servers) {
                continue;
            }
            if let Some(open) = self.first(servers.clone()).await {
                return Ok(reach.open.insert(self.opened(open)).clone());
            }
            tried = Some(servers);
        }
        reach.failed = Some(Instant::now());
        return Err(unanswered().into())
    }

    /// A server acting for this client's user other than `asked`'s, connected to as `reached` connects: for what
    /// `asked` hasn't answered in time, as a hedged request is (`rpc::HEDGE`). A server that's connected but stuck
    /// answers whether it's there and says it's still running what it was asked, so only another answering first
    /// tells it apart from one that's busy, and then it's asked in its place (`instead`). Nothing if no other server
    /// answers.
    pub(crate) async fn elsewhere(&self, asked: &Reached) -> Option<Arc<Reached>> {
        let stuck = asked.connection().remote_id();
        for now in [false, true] {
            let Ok(Some(servers)) = self.servers(now).await else { continue };
            if let Some(open) = self.first(servers.into_iter().filter(|server| server.id != stuck).collect()).await {
                return Some(self.opened(open));
            }
        }
        None
    }

    /// Connects to whichever of `servers` the relay says is ready (`Network::ready`) and finishes the handshake first.
    /// A server that's stuck, or isn't on, still finishes it, and was connected to first, then every request waited
    /// for the hedge (`rpc::HEDGE`) before it went to one that's ready. So one that isn't ready is kept aside, only
    /// for where no ready one connects, and nothing is waited for if the relay can't be asked. If it says none is
    /// ready, none is connected to: nothing is, as when the network's fallback is asleep and each connection waited
    /// out `CONNECT` for a server that wasn't there, so the request goes through the edge at once (`Client::held`),
    /// which wakes it (PTC, 4 Dec: 3 s more than the server's start).
    async fn first(&self, servers: Vec<EndpointAddr>) -> Option<Reached> {
        let ready = self.ready(servers.iter().map(|server| server.id).collect()).shared();
        let none_ready = async { ready.clone().await.is_some_and(|ready| ready.is_empty()) };
        let connecting = FuturesUnordered::from_iter(servers.into_iter().map(|server| self.connect(server)));
        tokio::select! {
            biased;
            true = none_ready => None,
            found = self.fastest(connecting, ready.clone()) => found,
        }
    }

    /// The first of `connecting` that's ready, as `ready` says, or the first that connects where none is.
    async fn fastest(
        &self,
        mut connecting: FuturesUnordered<impl std::future::Future<Output = Option<Reached>>>,
        ready: impl std::future::Future<Output = Option<Vec<EndpointId>>> + Clone,
    ) -> Option<Reached> {
        let mut aside: Option<Reached> = None;
        while let Some(connected) = connecting.next().await {
            let Some(open) = connected else { continue };
            let id = open.connection().remote_id();
            match ready.clone().await {
                Some(ready) if !ready.is_empty() && !ready.contains(&id) => {
                    // Not needed unless nothing ready connects, and only one is kept for that.
                    if aside.is_some() {
                        open.connection().close(VarInt::from_u32(0), b"a ready server is connected to");
                    } else {
                        aside = Some(open);
                    }
                }
                _ => {
                    if let Some(aside) = aside {
                        aside.connection().close(VarInt::from_u32(0), b"a ready server is connected to");
                    }
                    return Some(open);
                }
            }
        }
        aside
    }

    /// The latest build of each name the network's update has, as its edge says, which asks no server: a device looks
    /// there for a newer build of itself, and asks a server for one only once there is (`cli::serving::take_latest`).
    /// Every look asked a server, which kept it awake (PTC, 4 Dec: 19 a minute). `None` where there's no edge to ask, as
    /// in a network being built.
    pub async fn latest(&self) -> Result<Option<serde_json::Map<String, Value>>> {
        let Some(network) = self.link().network else { return Ok(None) };
        network.latest(&self.key).await.map(Some)
    }

    /// Which of `servers` the network's relay says are ready: `None` where it can't be asked, as in a network being
    /// built, which has none, or where it didn't answer, which it says to Telemetry.
    async fn ready(&self, servers: Vec<EndpointId>) -> Option<Vec<EndpointId>> {
        let network = self.link().network?;
        match network.ready(&self.key, &servers).await {
            Ok(ready) => Some(ready),
            Err(error) => {
                self.report(json!({"name": "one.client.ready", "error": format!("{error:#}")}));
                None
            }
        }
    }

    /// Has what's asked from now on asked over `answered`, which answered before `was` did, unless something else
    /// is asked over already.
    pub(crate) async fn instead(&self, was: &Arc<Reached>, answered: Arc<Reached>) {
        let mut reach = self.reach.lock().await;
        if reach.open.as_ref().is_none_or(|open| Arc::ptr_eq(open, was)) {
            reach.open = Some(answered);
        }
    }

    /// The keys of the network's servers that this device's person's keys are handed to, as its edge lists them now
    /// (`/sign-in/mine`), which only an owner's signed `add_server` adds to and no server can change. `None` in a network
    /// being built, which has no edge, where its servers are taken at their word as everything else there is.
    pub async fn network_servers(&self) -> Result<Option<Vec<String>>> {
        let Some(network) = self.link().network else { return Ok(None) };
        let theirs = network.mine(&self.key).await?.context("the network's edge doesn't know this device")?;
        theirs.servers.map(Some).context("the network's edge doesn't list its servers yet")
    }

    /// What the network's `network/server` says, which server it runs (`null` where it says none, and in a network
    /// being built, which has no edge), as its presigner gives it to any device of the network, signed by this one: the
    /// way a server on no list yet learns which to start.
    pub async fn network_server(&self) -> Result<Value> {
        let Some(network) = self.link().network else { return Ok(Value::Null) };
        let ask = json!({"read": "network/server"}).to_string();
        let mut request = crate::web()?.post(format!("{}/presigner/read", network.address.trim_end_matches('/'))).timeout(CONNECT * 3).body(ask.clone());
        for (name, value) in network.signed(&self.key, "/presigner/read", &ask)? {
            request = request.header(name, value);
        }
        let response = request.send().await?;
        let problem = response.headers().get("content-type").is_some_and(|kind| kind.as_bytes().starts_with(b"application/problem+json"));
        match response.status().as_u16() {
            404 if !problem => Ok(Value::Null),
            200 if !problem => Ok(serde_json::from_slice(&response.bytes().await?).unwrap_or(Value::Null)),
            status => bail!("the presigner answered {status} for network/server: {}", response.text().await.unwrap_or_default()),
        }
    }

    /// `data` encrypted to the network's edge, as its edge says its key is now (`/sign-in/mine`, over TLS to it), for
    /// what `about` says: a server passes it on and reads or changes nothing of it.
    pub(crate) async fn sealed_for_edge(&self, about: &str, data: &[u8]) -> Result<String> {
        let network = self.link().network.context("a network being built has no edge to encrypt to")?;
        let theirs = network.mine(&self.key).await?.context("the network's edge doesn't know this device")?;
        let (Some(edge), Some(x_wing)) = (theirs.edge, theirs.x_wing) else { bail!("the network's edge has no key to encrypt to yet") };
        let edge: iroh::PublicKey = edge.parse().context("the edge's key isn't one")?;
        Ok(data_encoding::BASE64.encode(&crate::sealed::seal(&edge, Some(&x_wing), about, data)?))
    }

    /// The servers acting for this client's user: the ones it kept, or with `now` the ones it's told when it asks.
    /// Nothing if it kept none, or has nobody to ask.
    async fn servers(&self, now: bool) -> Result<Option<Vec<EndpointAddr>>> {
        let Some(network) = self.link().network else {
            if now {
                return Ok(None);
            }
            let file = self.home.join("servers");
            let servers = fs::read(&file)
                .with_context(|| format!("{} doesn't say which servers to ask", file.display()))
                .context("This device hasn't joined a network")?;
            let servers = serde_json::from_slice(&servers)
                .with_context(|| format!("{} isn't servers' addresses", file.display()));
            return servers.map(Some);
        };
        let of = self.of()?;
        let cached = self.cached_servers(&of);
        if !now {
            return Ok(cached);
        }
        let servers = network
            .servers(&self.key, &of)
            .await
            // An edge that can't be reached (refused, no DNS, no answer in time) is the network not answering, as a
            // server not being reached is (`unanswered`), so the client says so (`Connection::Offline`).
            .map_err(|why| match why.downcast_ref::<reqwest::Error>() {
                Some(error) if error.is_connect() || error.is_timeout() || error.is_request() => crate::rpc::unanswered().into(),
                _ => why.context(format!("Couldn't ask {} which servers to reach", network.address)),
            })?;
        // One that was reached straight before is tried there again, beside the relay.
        let servers: Vec<EndpointAddr> = servers
            .into_iter()
            .map(|server| match cached.iter().flatten().find(|was| was.id == server.id) {
                Some(was) => server.with_addrs(was.addrs.iter().filter(|addr| addr.is_ip()).cloned()),
                None => server,
            })
            .collect();
        self.keep(SERVERS, &json!({"of": of}), &serde_json::to_value(&servers)?)?;
        Ok(Some(servers))
    }

    /// Whose servers this client asks: whoever its device signed in as, or in a network being built, who it says it
    /// acts as. A sharing link's holder asks the servers of whoever the link leads to, which it starts with.
    fn of(&self) -> Result<String> {
        let header = |what| self.says.iter().find(|(says, _)| *says == what).map(|(_, header)| header.as_str());
        Ok(match (header("link").map(|link| link.split('/').collect::<Vec<_>>()), header("as"), &self.link().who) {
            (Some(leads), ..) if leads[0] == "network" => "network/".to_owned(),
            (Some(leads), ..) if leads.len() > 2 => format!("{}/{}/", leads[0], leads[1]),
            (_, Some(acts_as), _) => format!("users/{acts_as}/"),
            (_, _, Some(who)) => format!("{who}/"),
            _ => bail!("This device isn't signed in here. In a network being built, ONE_AS says who it acts as."),
        })
    }

    /// The servers acting for `of` as this client last kept them, each with where it was last reached straight.
    fn cached_servers(&self, of: &str) -> Option<Vec<EndpointAddr>> {
        self.cached(SERVERS, &json!({"of": of})).and_then(|cached| serde_json::from_value(cached).ok())
    }

    /// Keeps `addr` as where `server` is reached straight, as a connection to it found it, so the next run of this
    /// device's clients tries it from the start, beside the relay, rather than waiting for the relay to find it again.
    fn reached_straight(&self, server: EndpointId, addr: SocketAddr) {
        let (Some(_), Ok(of)) = (self.link().network, self.of()) else { return };
        let Some(mut servers) = self.cached_servers(&of) else { return };
        let Some(cached) = servers.iter_mut().find(|cached| cached.id == server) else { return };
        let relay = cached.addrs.iter().filter(|addr| !addr.is_ip()).cloned();
        let now: std::collections::BTreeSet<_> = relay.chain([TransportAddr::Ip(addr)]).collect();
        if now != cached.addrs {
            cached.addrs = now;
            let cached = serde_json::to_value(&servers).map_err(anyhow::Error::from);
            if let Err(error) = cached.and_then(|servers| self.keep(SERVERS, &json!({"of": of}), &servers)) {
                self.report(json!({"name": "one.client.cache", "error": format!("{error:#}")}));
            }
        }
    }
}
