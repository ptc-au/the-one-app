//! What this server says it is at its network's edge, and what the edge answers: said as
//! it starts, each time what it is changes, and every 15 s, which is how the edge knows it's here (`SILENT` in
//! `core/edge/relay/presence.ts`). The edge answers which server is the network's active one, which runs the
//! network's relay, and where the network's update is, which says what this server is to do of it (`decide`), as the
//! network's updater (`core/edge/updater`) relies on. A server takes calls through the network's tunnel only while
//! it's ready, and leaves it first as it stops.
use super::Server;
use super::daemon::{self, Daemon};
use super::liveness::Liveness;
use super::tunnel::Tunnel;
use crate::database::bucket::BucketStore;
use client::serve::{Said, ServerUpdateStatus, Status};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// How often it says what it is when nothing changes: a third of how long the edge waits on one that says nothing.
const EVERY: Duration = Duration::from_secs(15);

/// How long it waits to look at the network's update again where the core's list hasn't the pair it's told to
/// prepare yet: each kind's list is published apart.
const LOOK_AGAIN: Duration = Duration::from_secs(60);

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
    /// Whether it does real work, which it says it's here only while.
    liveness: Arc<Liveness>,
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
            liveness: Liveness::start(server.clone()),
            server,
        }))
    }

    /// Says what it is at the edge, as it changes and every `EVERY`, until it stops: then it leaves the network's
    /// tunnel, and says it's stopping.
    pub async fn run(self: Arc<Self>) {
        let mut stopping = self.daemon.stopping.subscribe();
        let mut updates = self.server.network_update.subscribe();
        // Said again as it changes, and every `EVERY`; not for the network's update alone, which tells what this
        // server last said, so saying it again each time made a new one each time, a few a second while it rolled out.
        // What the update has it do changes what it is, which `changed` says.
        let mut say = true;
        loop {
            let stopped = *stopping.borrow();
            if say || stopped {
                self.look_others().await;
                let live = self.liveness.passes();
                self.tunnel.takes(live && self.daemon.ready() && !stopped && !self.aside.load(Ordering::SeqCst));
                // One that fails its liveness check says nothing, so the edge takes it as gone (`liveness`).
                if (live || stopped) && let Err(why) = self.report().await {
                    eprintln!("Couldn't say this server's status at the edge, so it's said again: {why:#}");
                }
            }
            if stopped {
                self.server.writes.active(None);
                return;
            }
            say = true;
            tokio::select! {
                () = self.daemon.changed.notified() => {}
                () = tokio::time::sleep(EVERY) => {}
                _ = updates.changed() => {
                    let update = updates.borrow_and_update().clone();
                    self.clone().instructed(update).await;
                    say = false;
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

    /// Says what it is at the edge, writes it in `servers/<key>/build` where it changed, and acts on what the edge
    /// answers; then tells the program the edge took it as this build.
    async fn report(self: &Arc<Self>) -> anyhow::Result<()> {
        if self.network.address.is_empty() {
            return Ok(());
        }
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
        let mut said = daemon::presence(&self.daemon, &self.server.build_name(), &self.server.config.name, self.installed, json!(devices), None);
        said["aside"] = json!(self.aside.load(Ordering::SeqCst));
        let said = said.to_string();
        let path = "/presence";
        let mut request = client::web()?.post(format!("{}{path}", self.network.address.trim_end_matches('/'))).body(said.clone());
        for (name, value) in self.network.signed(&self.key, path, &said)? {
            request = request.header(name, value);
        }
        let sent = std::time::Instant::now();
        let response = request.timeout(Duration::from_secs(10)).send().await?;
        anyhow::ensure!(response.status().is_success(), "the edge didn't take it: {}", response.status());
        let heard: Value = response.json().await?;
        self.write_build().await?;
        self.heard(heard, sent).await;
        self.daemon.say(&Said::Reported { build: self.server.build_name() });
        Ok(())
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

    /// What the edge answered a report `sent` then: which server runs the network's relay, which is active, and the
    /// network's update.
    async fn heard(self: &Arc<Self>, heard: Value, sent: std::time::Instant) {
        let me = &self.server.config.key;
        // It runs writes while the edge says it's the active one and it's ready (`writes`).
        let active = heard["active"]["key"].as_str() == Some(me.as_str()) && self.daemon.ready();
        self.server.writes.active(active.then_some(sent));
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
        // Only where it changed: the edge answers it with every report, and the run loop reports again as it changes.
        if let Some(update) = heard["update"].as_str().and_then(|u| serde_json::from_str::<Value>(u).ok()) {
            let update = update["params"].clone();
            self.server.network_update.send_if_modified(|was| *was != update && { *was = update; true });
        }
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

/// Whether this is the network's Cloudflare server (`core/edge/server`), which its Durable Object starts with `ONE_CLOUDFLARE`.
pub fn on_cloudflare() -> bool {
    std::env::var("ONE_CLOUDFLARE").is_ok_and(|value| value == "1")
}

/// How recently a server that isn't connected was seen, in milliseconds, for it to be coming back (`OneCore.Servers`'s `@left`).
const LEFT: i64 = 60_000;

/// What the edge says of the network's servers other than this one: whether one is ready, and which are gone: not here
/// as ready, starting or stopping, connected, or seen within `LEFT`, which one restarting onto an update is.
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
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_millis() as i64;
    let at = |key: &&str| presence["presence"][*key].clone();
    let here = |at: &Value| {
        at["server_ready"] == true
            || matches!(at["server_daemon_status"].as_str(), Some("starting" | "stopping"))
            || at["connected"] == true
            || at["last_seen"].as_i64().is_some_and(|seen| now - seen < LEFT)
    };
    Ok(Others {
        ready: keys.iter().any(|key| at(key)["server_ready"] == true),
        gone: keys.iter().filter(|key| !here(&at(key)) || at(key)["server_ready_reason"] == "aside").map(|key| key.to_string()).collect(),
    })
}
