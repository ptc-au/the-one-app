//! What this server says it is at its network's edge, and what the edge answers, over one WebSocket to the edge's
//! `/presence` (`core/edge/relay/presence.ts`), which is how the edge knows it's here: said as it opens and each time
//! what it is changes. The edge answers which server is the network's active one, which runs the network's relay, and
//! where the network's update is, which says what this server is to do of it (`decide`), as the network's updater
//! (`core/edge/updater`) relies on; and tells it again whenever any of that changes. A server takes calls through the
//! network's tunnel only while it's ready, and leaves it first as it stops.
use super::Server;
use super::daemon::{self, Daemon};
use super::tunnel::Tunnel;
use crate::database::bucket::BucketStore;
use client::serve::{Said, ServerUpdateStatus, Status};
use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

/// How long the edge takes a server whose WebSocket ended without its saying it's stopping as here still: the edge's
/// `KEEPALIVE` (`core/edge/relay/holder.ts`). It sends `ping` every third of it, which the edge answers `pong`, and
/// runs writes only while a ping it sent within it was answered (`writes.rs`), so it stops before the edge can make
/// another server active (`core/edge/checks/keepalive.ts`).
pub const KEEPALIVE: Duration = Duration::from_secs(30);

/// How long it waits to look at the network's update again where the core's list hasn't the pair it's told to
/// prepare yet: each kind's list is published apart.
const LOOK_AGAIN: Duration = Duration::from_secs(60);

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Its WebSocket at the edge while it's open.
struct Session {
    socket: Socket,
    /// When it sent each ping the edge hasn't answered yet, which it answers in turn.
    pings: std::collections::VecDeque<Instant>,
    /// When it sent the last of what the edge answered: the ask to open it, or a ping.
    answered: Instant,
    /// Whether the edge last told it it's the network's active server, and it's ready.
    active: bool,
    /// How many times the edge last told it a server came or went.
    moved: Option<i64>,
    /// The devices it last said were connected.
    devices: Value,
    /// When it last said it was asked something (`Server::last_call`).
    called: i64,
}

/// A server build and the `one` that runs it, as a server says it's on, checked, or taken to: either may be unsaid.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub build: Option<String>,
    pub program: Option<String>,
}

/// What a server does as the network's update tells it something (`decide`).
#[derive(Debug, PartialEq, Eq)]
pub enum Decided {
    /// Say `prepare`, where the core's list has a pair other than this one.
    Prepare(Pair),
    Go,
    Nothing,
}

pub struct Lifecycle {
    pub server: Arc<Server>,
    pub daemon: Arc<Daemon>,
    pub tunnel: Tunnel,
    key: iroh::SecretKey,
    pub network: client::Network,
    /// Whether it was installed from a release, which alone takes builds: a network being built's servers don't.
    installed: bool,
    /// The pair it said `prepare` for, said once until the program says it began.
    asked: Mutex<Option<Pair>>,
    looking: AtomicBool,
    /// The network's update as the updater last said it.
    update: Mutex<Option<Value>>,
    /// Whether it's the network's Cloudflare server with another of the network's servers ready, so it takes no calls
    /// said at the edge, which then takes it as not ready.
    aside: AtomicBool,
    /// The status and build it last wrote in `servers/<key>/build`.
    written: Mutex<Option<(Status, String)>>,
}

impl Lifecycle {
    pub fn new(server: Arc<Server>, daemon: Arc<Daemon>, tunnel: Tunnel) -> anyhow::Result<Arc<Lifecycle>> {
        let key = client::key(&server.config.work.join("key"))?;
        let address = server.config.address.clone().unwrap_or_default();
        let network = client::Network { address, token: token("network") };
        let installed = !server.config.development;
        Ok(Arc::new(Lifecycle {
            daemon,
            tunnel,
            key,
            network,
            installed,
            asked: Mutex::default(),
            looking: AtomicBool::new(false),
            update: Mutex::default(),
            aside: AtomicBool::new(false),
            written: Mutex::default(),
            server,
        }))
    }

    /// Keeps its WebSocket at the edge open, saying what it is as that changes, until it stops: then it leaves the network's tunnel, stops writing, says it's stopping and closes it so.
    pub async fn run(self: Arc<Self>) {
        let mut stopping = self.daemon.stopping.subscribe();
        let mut updates = self.server.network_update.subscribe();
        let mut session: Option<Session> = None;
        let mut ping = tokio::time::interval(KEEPALIVE / 3);
        ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Said again as it changes; not for the network's update alone, which tells what this server last said, so
        // saying it again each time made a new one each time, a few a second while it rolled out. What the update has
        // it do changes what it is, which `changed` says.
        let mut say = true;
        loop {
            let stopped = *stopping.borrow();
            self.tunnel.takes(self.daemon.ready() && !stopped && !self.aside.load(Ordering::SeqCst));
            if stopped {
                return self.stop(session).await;
            }
            if session.is_none() && !self.network.address.is_empty() {
                tokio::select! {
                    opened = self.open() => match opened {
                        Ok(opened) => {
                            // A Cloudflare server knows whether it steps aside before it says what it is.
                            self.look_others().await;
                            self.say_environment().await;
                            (session, say) = (Some(opened), true);
                        }
                        Err(why) => eprintln!("Couldn't open this server's WebSocket at the edge, so it's opened again: {why:#}"),
                    },
                    _ = stopping.changed() => continue,
                }
            }
            if say && let Some(open) = &mut session {
                let said = self.said().await;
                open.devices = said["devices"].clone();
                open.called = said["last_call"].as_i64().unwrap_or_default();
                if let Err(why) = open.socket.send(Message::text(said.to_string())).await {
                    eprintln!("Couldn't say this server's status at the edge, so it opens its WebSocket again: {why:#}");
                    session = None;
                }
            }
            say = false;
            tokio::select! {
                () = self.daemon.changed.notified() => say = true,
                _ = ping.tick() => say = self.pinged(&mut session).await,
                heard = next(&mut session) => match heard {
                    Some(Ok(message)) => say = self.heard(session.as_mut().expect("it's open"), message).await,
                    Some(Err(why)) => {
                        eprintln!("This server's WebSocket at the edge failed, so it's opened again: {why:#}");
                        session = None;
                    }
                    None => session = None,
                },
                _ = updates.changed() => {
                    let update = updates.borrow_and_update().clone();
                    self.clone().instructed(update).await;
                }
                () = self.daemon.relay_registered.notified() => {
                    if let Some(endpoint) = self.server.endpoint.get() {
                        endpoint.network_change().await;
                    }
                }
                _ = stopping.changed() => {}
            }
        }
    }

    /// Opens its WebSocket at the edge, signed as a GET is, with the TLS iroh reaches the relay with.
    async fn open(&self) -> anyhow::Result<Session> {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let path = "/presence";
        let url = format!("{}{path}", self.network.address.trim_end_matches('/')).replacen("http", "ws", 1);
        let mut request = url.into_client_request()?;
        for (name, value) in self.network.signed(&self.key, path, "")? {
            request.headers_mut().insert(name, value.parse()?);
        }
        let tls = iroh::tls::CaTlsConfig::default().client_config(iroh::tls::default_provider())?;
        let began = Instant::now();
        let connector = tokio_tungstenite::Connector::Rustls(Arc::new(tls));
        let (socket, _) = tokio_tungstenite::connect_async_tls_with_config(request, None, true, Some(connector)).await.map_err(|error| match error {
            tokio_tungstenite::tungstenite::Error::Http(refused) => {
                anyhow::anyhow!("the edge answered {}: {}", refused.status(), String::from_utf8_lossy(refused.body().as_deref().unwrap_or_default()))
            }
            error => error.into(),
        })?;
        Ok(Session { socket, pings: Default::default(), answered: began, active: false, moved: None, devices: Value::Null, called: 0 })
    }

    /// Every third of `KEEPALIVE`: closes its WebSocket where no ping it sent within `KEEPALIVE` was answered, so it's
    /// opened again, or pings. Gives whether the devices connected changed, or it was asked something since it last said,
    /// which it says then, at most this often: a run connects to the relay and leaves for each terminal `one`, a few times
    /// a second at times (5 Dec), and a person asks as often.
    async fn pinged(&self, session: &mut Option<Session>) -> bool {
        let Some(open) = session else { return false };
        if open.answered.elapsed() >= KEEPALIVE {
            eprintln!("The edge answered none of this server's pings for {} s, so it opens its WebSocket again", KEEPALIVE.as_secs());
            *session = None;
            return false;
        }
        open.pings.push_back(Instant::now());
        if let Err(why) = open.socket.send(Message::text("ping")).await {
            eprintln!("Couldn't ping the edge, so this server opens its WebSocket again: {why:#}");
            *session = None;
            return false;
        }
        self.devices().await != open.devices || self.server.last_call.load(Ordering::Relaxed) != open.called
    }

    /// What it heard over its WebSocket: `pong`, by which its word that it's active lasts from the ping's sending, or
    /// what the edge tells it. Gives whether it says what it is again: where the Cloudflare server steps aside or back.
    async fn heard(self: &Arc<Self>, open: &mut Session, message: Message) -> bool {
        let told: Value = match message {
            Message::Text(text) if text.as_str() == "pong" => {
                if let Some(sent) = open.pings.pop_front() {
                    open.answered = sent;
                    self.server.writes.active(open.active.then_some(sent));
                }
                return false;
            }
            Message::Text(text) => match serde_json::from_str(&text) {
                Ok(told) => told,
                Err(why) => {
                    eprintln!("The edge said what isn't JSON: {why}");
                    return false;
                }
            },
            _ => return false,
        };
        if let Some(error) = told["error"].as_str() {
            eprintln!("The edge didn't take this server's status: {error}");
            return false;
        }
        if let Err(why) = self.write_build().await {
            eprintln!("Couldn't write this server's build in the bucket: {why:#}");
        }
        open.active = self.told(&told).await;
        self.server.writes.active(open.active.then_some(open.answered));
        self.daemon.say(&Said::Reported { build: self.server.build_name() });
        // Only one that came or went may have lost what it ran.
        let moved = told["moved"].as_i64();
        if moved == open.moved {
            return false;
        }
        open.moved = moved;
        self.server.forget_servers();
        let aside = self.aside.load(Ordering::SeqCst);
        self.look_others().await;
        aside != self.aside.load(Ordering::SeqCst)
    }

    /// Stops writing, then says it's stopping and closes its WebSocket so, which the edge takes as gone at once.
    async fn stop(&self, session: Option<Session>) {
        self.server.writes.active(None);
        if let Err(why) = self.write_build().await {
            eprintln!("Couldn't write this server's build in the bucket: {why:#}");
        }
        let Some(mut open) = session else { return };
        let said = self.said().await.to_string();
        let close = CloseFrame { code: CloseCode::Normal, reason: "stopping".into() };
        if let Err(why) = async { open.socket.send(Message::text(said)).await?; open.socket.close(Some(close)).await }.await {
            eprintln!("Couldn't say at the edge this server is stopping: {why:#}");
        }
    }

    /// Says this server's env file at the edge (`/relay/environment`), as its WebSocket opens: the network's Cloudflare
    /// server is started with it (`core/edge/server/worker.ts`), and has no env file of its own, so the bucket's keys
    /// and every app's reach it from the servers that have them, and a key rotated in theirs reaches it as they start
    /// again. Personal's Cloudflare server had no bucket keys on the runtime, and `one serve run` took it for a device,
    /// which never served (6 Dec). The file is the one `one serve run` gives each build (`clients/cli/src/serving/daemon.rs`),
    /// beside this server's home, but for what the Cloudflare server is given by its Worker, which the edge refuses.
    /// The Cloudflare server says nothing, as what it has is what it was given.
    async fn say_environment(&self) {
        if on_cloudflare() {
            return;
        }
        let Some(file) = self.server.config.work.parent().map(|server| server.join("env")) else { return };
        let Ok(given) = dotenvy::from_path_iter(&file) else { return };
        let own = |name: &str| name.starts_with("ONE_") || matches!(name, "TUNNEL_TOKEN" | "RELAY_TOKEN" | "PORT");
        let environment: serde_json::Map<String, Value> =
            given.filter_map(Result::ok).filter(|(name, _)| !own(name)).map(|(name, value)| (name, json!(value))).collect();
        if environment.is_empty() {
            return;
        }
        let path = "/relay/environment";
        let body = json!({ "environment": environment }).to_string();
        let said = async {
            let mut request = client::web()?.post(format!("{}{path}", self.network.address.trim_end_matches('/')));
            for (name, value) in self.network.signed(&self.key, path, &body)? {
                request = request.header(name, value);
            }
            request.header("content-type", "application/json").body(body.clone()).timeout(Duration::from_secs(10)).send().await?.error_for_status()?;
            anyhow::Ok(())
        };
        match said.await {
            Ok(()) => eprintln!("This server said its environment at the edge: {} names", environment.len()),
            Err(why) => eprintln!("Couldn't say this server's environment at the edge, so the Cloudflare server has what was said before: {why:#}"),
        }
    }

    /// Looks at the network's other servers: it takes over the databases of one that's gone, and a Cloudflare server steps aside,
    /// as it does while another is ready, and back in once none is: it takes no calls then, and the main server takes
    /// them all. Where the edge can't say, it stays as it was.
    async fn look_others(&self) {
        let listed = self.server.server_keys().await.unwrap_or_default();
        match others(&self.network, &self.key, &listed, &self.server.config.key).await {
            Ok(others) => {
                self.server.actors.gone(others.gone);
                if on_cloudflare() && self.aside.swap(others.ready, Ordering::SeqCst) != others.ready {
                    eprintln!("{}", if others.ready { "This Cloudflare server steps aside while another of the network's servers is ready" } else { "This Cloudflare server is back: no other of the network's servers is ready" });
                }
            }
            Err(why) => eprintln!("Couldn't tell which of the network's other servers are here, so this server stays as it was: {why:#}"),
        }
    }

    /// The runs of clients connected to the relay, by the device each is for, as a server says them.
    async fn devices(&self) -> Value {
        let mut devices: std::collections::BTreeMap<String, Vec<String>> = Default::default();
        let told = self.daemon.relay_devices.lock().unwrap().clone();
        let runs = [told, self.tunnel.devices().await].concat();
        // A device is connected while any run of it is, listed with the runs a server asks: all but a terminal's `one`,
        // which says it answers none of the device's own tools.
        for (device, run, tools) in runs {
            let asked = devices.entry(device).or_default();
            if tools != Some(false) {
                asked.push(run);
            }
        }
        json!(devices)
    }

    /// What it says it is at the edge.
    async fn said(&self) -> Value {
        let mut said = daemon::presence(&self.daemon, &self.server.build_name(), &self.server.config.name, self.installed, self.devices().await, Some(self.server.last_call.load(Ordering::Relaxed)).filter(|at| *at > 0));
        said["aside"] = json!(self.aside.load(Ordering::SeqCst));
        said
    }

    /// Writes what this server says of itself in `servers/<key>/build`, where it changed:
    /// which build it is, and its status.
    async fn write_build(&self) -> anyhow::Result<()> {
        let (status, build) = (self.daemon.status(), self.server.build_name());
        if self.written.lock().unwrap().as_ref() == Some(&(status.clone(), build.clone())) {
            return Ok(());
        }
        let protocol: Value = serde_json::from_str(include_str!("../../../protocol.json"))?;
        let mut said = json!({
            "build": build,
            "target": format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
            "device": std::env::var("ONE_DEVICE").ok(),
            "installed": self.installed,
            "runtime": null,
            "protocol": protocol,
        });
        said.as_object_mut().expect("an object").extend(serde_json::to_value(&status)?.as_object().cloned().unwrap_or_default());
        let (bucket, blob) = (self.server.config.bucket.clone(), format!("servers/{}/build", self.server.config.key));
        tokio::task::spawn_blocking(move || bucket.write(&blob, said.to_string().as_bytes())).await??;
        *self.written.lock().unwrap() = Some((status, build));
        self.server.tell_built();
        Ok(())
    }

    /// What the edge told: which server runs the network's relay, which is active, and the network's update. Gives
    /// whether this server runs writes: it's the active one and it's ready (`writes`).
    async fn told(self: &Arc<Self>, heard: &Value) -> bool {
        let me = &self.server.config.key;
        let active = heard["active"]["key"].as_str() == Some(me.as_str()) && self.daemon.ready();
        self.tunnel.relay(heard["relay"].as_str() == Some(me), Some(&self.daemon), &self.network, &self.key).await;
        if let (Some(epoch), key) = (heard["active"]["epoch"].as_i64(), heard["active"]["key"].as_str()) {
            let mut active = self.server.active.lock().unwrap();
            if active.as_ref().is_none_or(|(_, was)| *was < epoch) {
                *active = Some((key.map(String::from), epoch));
                self.daemon.say(&Said::Active(key == Some(me.as_str())));
                // The network's active server takes its core apps to the build it runs, as it starts on one or is
                // made active: once per network, and a server that runs its build takes them again only where
                // they're still behind it (`Server::update_core_apps`).
                if key == Some(me.as_str()) && self.installed {
                    let server = self.server.clone();
                    tokio::spawn(async move {
                        if let Err(why) = server.update_core_apps().await {
                            eprintln!("{why}");
                        }
                    });
                }
            }
        }
        if let Some(devices) = heard["devices"].as_object() {
            self.server.relay_runs(devices);
        }
        // Acted on as the run loop hears it, as what the edge tells through the tunnel is (`Server::network_update`).
        // Only where it changed: the edge tells it with all else, and this server says what it is again as it changes.
        if let Some(update) = heard["update"].as_str().and_then(|u| serde_json::from_str::<Value>(u).ok()) {
            let update = update["params"].clone();
            self.server.network_update.send_if_modified(|was| *was != update && { *was = update; true });
        }
        active
    }

    /// What the network's updater says, `update`: kept, and what this server is to do of it said to the program.
    async fn instructed(self: Arc<Self>, update: Value) {
        if !update.is_object() {
            return;
        }
        *self.update.lock().unwrap() = Some(update.clone());
        let status = self.daemon.status();
        let target = target(&update, &status);
        let told = if self.installed { update["servers"][&self.server.config.key].as_str() } else { None };
        let asked = self.asked.lock().unwrap().clone();
        match decide(told, &target, &status, &self.server.build_name(), asked.as_ref()) {
            Decided::Prepare(from) => {
                if self.looking.load(Ordering::SeqCst) {
                    return;
                }
                if let Some(code) = self.code_only(&target, &status).await {
                    *self.asked.lock().unwrap() = Some(target);
                    tokio::spawn(self.take_code(code));
                } else if listed(&status, &from).await {
                    *self.asked.lock().unwrap() = Some(target);
                    self.daemon.say(&Said::Prepare);
                } else {
                    // Looked at again a minute on, as the updater's other changes read nothing of GitHub until then.
                    self.looking.store(true, Ordering::SeqCst);
                    tokio::spawn(async move {
                        tokio::time::sleep(LOOK_AGAIN).await;
                        self.looking.store(false, Ordering::SeqCst);
                        let update = self.update.lock().unwrap().clone();
                        if let Some(update) = update {
                            self.server.network_update.send_replace(update);
                        }
                    });
                }
            }
            Decided::Go => self.daemon.say(&Said::Go),
            Decided::Nothing => {}
        }
    }

    /// The `server-code` of `target`, where it's all that changes: the core's release lists it with the runtime this
    /// server runs, and this server's `one` is the one the update takes it to. Such a build is taken in place
    /// (`take_code`), and any other by the program keeping this server running, which restarts it.
    async fn code_only(&self, target: &Pair, status: &Status) -> Option<Value> {
        let runtime = super::code::runtime_of(&self.server.code().tools)?;
        let (_, kind) = status.program_name.as_deref()?.split_once('/')?;
        let list = daemon::released(kind).await.ok()?;
        let build = |name: &str| list.get(name).and_then(|b| b["build"].as_str());
        super::code::in_place_to(Some(&runtime), build("server-runtime"), build("server-code"), target, status.program.as_deref())
            .then(|| list["server-code"].clone())
    }

    /// Takes the `server-code` build `code` in place (`code.rs`), and says it's on it. One it couldn't take is
    /// prepared by the program keeping this server running, as any build is, which says why where that fails too.
    async fn take_code(self: Arc<Self>, code: Value) {
        let began = std::time::Instant::now();
        let booted = self.server.code().tools.clone();
        match super::code::take(&self.server.config.work, &booted, &code).await {
            Ok(code) => {
                self.server.run_code(code);
                eprintln!("Took the code in place in {} ms", began.elapsed().as_millis());
                self.daemon.changed.notify_one();
                // The network's active server takes its core apps to the build it runs, as it does as it starts on one.
                let active = self.server.active.lock().unwrap().as_ref().and_then(|(key, _)| key.clone());
                if self.installed && active.as_deref() == Some(self.server.config.key.as_str()) {
                    if let Err(why) = self.server.update_core_apps().await {
                        eprintln!("{why}");
                    }
                }
            }
            Err(why) => {
                eprintln!("Couldn't take the code of {} in place, so its program prepares it: {why:#}", code["build"]);
                self.daemon.say(&Said::Prepare);
            }
        }
    }
}

/// What its WebSocket at the edge says next, where it's open; nothing ever where it isn't.
async fn next(session: &mut Option<Session>) -> Option<Result<Message, tokio_tungstenite::tungstenite::Error>> {
    match session {
        Some(open) => open.socket.next().await,
        None => std::future::pending().await,
    }
}

/// The token a server shows its network's edge: the list of servers it's on.
pub fn token(owner: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json!({ "list": format!("{owner}/") }).to_string())
}

/// The pair the network's update takes a server to, as the server says what runs it:
/// the latest server build, and the latest of its `one`, where the updater says.
pub fn target(update: &Value, status: &Status) -> Pair {
    let serving = &update["serving"];
    let build = serving["server-code"].as_str().or(update["build"].as_str()).map(String::from);
    let program = status.program_name.as_deref().and_then(|name| serving[name].as_str()).map(String::from);
    Pair { build, program }
}

/// What a server does as the network's update tells it `told`, with no I/O, which
/// `core/edge/checks/update.ts` relies on: given the pair it's taken to, what it is, the build it runs, and the pair
/// it said `prepare` for already.
pub fn decide(told: Option<&str>, target: &Pair, status: &Status, running: &str, asked: Option<&Pair>) -> Decided {
    let at = status.server_update_status;
    let next = Pair { build: status.next_build.clone(), program: status.next_program.clone() };
    let checked = at == ServerUpdateStatus::Checked && on(target, &next);
    let now = Pair { build: Some(running.to_string()), program: status.program.clone() };
    let from = if at == ServerUpdateStatus::UpToDate && !on(target, &now) {
        Some(now)
    } else if at == ServerUpdateStatus::Checked && !checked && older(&next, target) {
        Some(next)
    } else {
        None
    };
    match (told, from) {
        (Some("prepare"), Some(from)) if asked != Some(target) => Decided::Prepare(from),
        (Some("go"), _) if checked => Decided::Go,
        _ => Decided::Nothing,
    }
}

/// Whether a server on `server` is on `target`: any `one` where either doesn't say, and any as new as the target's.
fn on(target: &Pair, server: &Pair) -> bool {
    server.build == target.build
        && match (&target.program, &server.program) {
            (Some(want), Some(has)) => count(has) >= count(want),
            _ => true,
        }
}

/// Whether the pair `next` is older than `target` in its build or its `one`.
fn older(next: &Pair, target: &Pair) -> bool {
    let count = |b: &Option<String>| b.as_deref().map_or(0, count);
    count(&next.build) < count(&target.build) || (target.program.is_some() && count(&next.program) < count(&target.program))
}

/// The count of commits in a build's metadata (`tooling/version`): `0.22.4+3100.abcdef` is 3100, and 0 for none.
pub fn count(build: &str) -> u64 {
    let metadata = build.split_once('+').map_or("", |(_, m)| m);
    metadata.split('.').next().and_then(|n| n.parse().ok()).unwrap_or(0)
}

/// Whether the core's list of builds for this server's kind of machine has a pair other than `from`.
async fn listed(status: &Status, from: &Pair) -> bool {
    let Some((program, target)) = status.program_name.as_deref().and_then(|n| n.split_once('/')) else { return false };
    match daemon::released(target).await {
        Ok(list) => {
            let code = list.get("server-runtime").and(list.get("server-code")).and_then(|c| c["build"].as_str()).map(String::from);
            let one = list.get(program).and_then(|p| p["build"].as_str()).map(String::from);
            Pair { build: code.or(from.build.clone()), program: one.or(from.program.clone()) } != *from
        }
        Err(e) => {
            eprintln!("Couldn't read the core's list of builds: {e:#}");
            false
        }
    }
}

/// Whether this is the network's Cloudflare server (`core/edge/server`), which its Durable Object starts with
/// `ONE_CLOUDFLARE`, or `ONE_FALLBACK` until every network's edge sets the new name.
pub fn on_cloudflare() -> bool {
    ["ONE_CLOUDFLARE", "ONE_FALLBACK"].iter().any(|name| std::env::var(name).is_ok_and(|value| value == "1"))
}

/// What the edge says of the network's servers other than this one: whether one is ready, and which are gone: not here
/// as ready, starting or stopping (which the edge tells every server again as it ends), or connected.
pub struct Others {
    pub ready: bool,
    /// The servers that aren't here, or are aside (a Cloudflare server takes no calls): a database whose lease one holds is taken over.
    pub gone: Vec<String>,
}

/// What the edge says of the servers `listed`, but for `me`, as the server whose key is `key` asks (`core/edge/relay/presence.ts`).
pub async fn others(network: &client::Network, key: &::iroh::SecretKey, listed: &[String], me: &str) -> anyhow::Result<Others> {
    let keys: Vec<&str> = listed.iter().map(String::as_str).filter(|listed| *listed != me).collect();
    if keys.is_empty() {
        return Ok(Others { ready: false, gone: vec![] });
    }
    let path = "/presence";
    let mut request = client::web()?.get(format!("{}{path}", network.address.trim_end_matches('/'))).query(&[("keys", keys.join(","))]);
    for (name, value) in network.signed(key, path, "")? {
        request = request.header(name, value);
    }
    let presence: Value = request.timeout(Duration::from_secs(10)).send().await?.error_for_status()?.json().await?;
    let at = |key: &&str| presence["presence"][*key].clone();
    let here = |at: &Value| {
        at["server_ready"] == true
            || matches!(at["server_daemon_status"].as_str(), Some("starting" | "stopping"))
            || at["connected"] == true
    };
    Ok(Others {
        ready: keys.iter().any(|key| at(key)["server_ready"] == true),
        gone: keys.iter().filter(|key| !here(&at(key)) || at(key)["server_ready_reason"] == "aside").map(|key| key.to_string()).collect(),
    })
}
