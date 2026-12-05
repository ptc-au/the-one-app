//! What the runtime's server and the program keeping it running (`one serve run`, `clients/cli/src/serving/daemon.rs`)
//! say to each other, as One Core's release does (`OneCore.Release`): a line of JSON each, one of the `client` crate's
//! messages (`client::serve`), `Said` on its output and `Told` on its input. The program says what the server is in
//! `ONE_SERVER_STATUS` as it starts it, and on its input as that changes; the server says it's running, that the edge
//! took what it said it is, and what the network's updater asks of it. Its input closing is its stop.
use client::serve::{RelayRun, Said, ServerDaemonStatus, ServerMembership, Status, Told};
use serde_json::{Map, Value, json};
use std::io::{BufRead, Write};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::{Notify, watch};

/// Where the core's builds are listed, a list for each kind of machine (`core/edge/updater/releases.ts`).
const RELEASES: &str = "https://github.com/ptc-au/the-one-app/releases/latest/download";

/// What the program keeping this server running said of it, and what this server waits on of it.
pub struct Daemon {
    /// The build it was started as, which it says it is at the edge (`ONE_BUILD`).
    pub build: String,
    status: Mutex<Status>,
    /// Started beside the build it takes over from (`ONE_SERVER_STANDBY`), until it's told to take over.
    standby: AtomicBool,
    taken_over: Notify,
    /// Whether the program runs the network's relay for it, where the edge names it to (`ONE_RELAYS`).
    pub relays: bool,
    /// The runs of clients connected to the relay the program runs, as it last said.
    pub relay_devices: Mutex<Vec<(String, String, Option<bool>)>>,
    /// Told each time what it is changes, so it's said at the edge.
    pub changed: Notify,
    /// Told once the relay's tunnel has registered, so this server's endpoint connects to it now.
    pub relay_registered: Notify,
    /// Whether its input has closed: it's stopping.
    pub stopping: watch::Sender<bool>,
}

impl Daemon {
    /// The program's word, from this server's environment, where `one serve run` started it (`ONE_SERVER_STATUS`).
    pub fn from_env() -> Option<Daemon> {
        let status = std::env::var("ONE_SERVER_STATUS").ok()?;
        let status = serde_json::from_str(&status).ok()?;
        Some(Daemon {
            build: std::env::var("ONE_BUILD").unwrap_or_else(|_| concat!("runtime-", env!("CARGO_PKG_VERSION")).into()),
            status: Mutex::new(status),
            standby: AtomicBool::new(std::env::var("ONE_SERVER_STANDBY").is_ok_and(|s| s == "1")),
            taken_over: Notify::new(),
            relays: std::env::var("ONE_RELAYS").is_ok_and(|s| s == "1"),
            relay_devices: Mutex::default(),
            changed: Notify::new(),
            relay_registered: Notify::new(),
            stopping: watch::channel(false).0,
        })
    }

    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }

    /// Whether it's ready: active, one of the network's servers, and running (`OneCore.Server.up?/0`).
    pub fn ready(&self) -> bool {
        let status = self.status();
        status.server_membership == ServerMembership::Active && status.server_daemon_status == ServerDaemonStatus::Running
    }

    pub fn standby(&self) -> bool {
        self.standby.load(Ordering::SeqCst)
    }

    /// Says `said` to the program, a line on this server's output.
    pub fn say(&self, said: &Said) {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{said}");
        let _ = out.flush();
    }

    /// Says it has loaded what it runs on standby, and returns once it's told to take over, the build beside it having
    /// stopped (`OneCore.Release.take_over/0`).
    pub async fn take_over(&self) {
        let told = self.taken_over.notified();
        tokio::pin!(told);
        told.as_mut().enable();
        self.say(&Said::Standby);
        if self.standby() {
            told.await;
        }
    }

    /// Reads what the program tells it, a line at a time on its own thread, until its input closes, and then says it's
    /// stopping (`stopping`).
    pub fn read(self: &std::sync::Arc<Self>, rt: tokio::runtime::Handle) {
        let me = self.clone();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                match serde_json::from_str::<Told>(&line) {
                    Ok(told) => me.told(told, &rt),
                    Err(e) => eprintln!("The program keeping this server running said what it doesn't read ({e}): {line}"),
                }
            }
            me.stopping.send_replace(true);
        });
    }

    fn told(self: &std::sync::Arc<Self>, told: Told, rt: &tokio::runtime::Handle) {
        match told {
            Told::Status(status) => {
                let mut was = self.status.lock().unwrap();
                if *was != status {
                    *was = status;
                    self.changed.notify_one();
                }
            }
            Told::TakeOver { .. } => {
                self.standby.store(false, Ordering::SeqCst);
                self.taken_over.notify_one();
            }
            // Kept for the next report, as One Core keeps them (`OneCore.Release`): a run connects to the relay and leaves
            // for each terminal `one`, which reported each time 0.5 times a second on the personal network (5 Dec).
            Told::RelayDevices { relay_devices } => *self.relay_devices.lock().unwrap() = relay_devices,
            Told::RelayRegistered { .. } => self.relay_registered.notify_one(),
            Told::Latest { latest } => {
                let me = self.clone();
                rt.spawn(async move {
                    me.say(&match released(&latest).await {
                        Ok(builds) => Said::Latest { builds },
                        Err(why) => Said::NoLatest { why: format!("{why:#}") },
                    })
                });
            }
            // What its start read of the bucket is One Core's (`OneCore.Bucket.Prefetch`): the runtime reads its own.
            Told::Prefetching { .. } | Told::Prefetched { .. } => {}
            // Never told: it says it doesn't take a build in place (`Said::Running`'s `switches`).
            Told::Switch { .. } => {}
        }
    }

    /// Has the program run the network's relay for it, as `run` says, or stop it.
    pub fn relay(&self, run: Option<RelayRun>) {
        self.say(&Said::Relay(run));
    }
}

/// The core's latest builds for the kind of machine `target`, each with its link, as its release lists them now
/// (`OneCore.Builds.download/2`): none for a kind it makes no builds for.
pub async fn released(target: &str) -> anyhow::Result<Map<String, Value>> {
    // GitHub serves a list by its link as it was for minutes after a release replaces it, so each read asks for one it
    // hasn't served (`OneCore.Builds.listed/1`).
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?.as_nanos();
    let response = client::web()?.get(format!("{RELEASES}/{target}.json?{nanos}")).send().await?;
    match response.status().as_u16() {
        200 => {
            let mut list: Map<String, Value> = response.json().await?;
            list.remove("server");
            Ok(list)
        }
        404 => Ok(Map::new()),
        status => anyhow::bail!("the release answered {status}"),
    }
}

/// What a server tells its network's edge it is, beside its status (`OneCore.Servers.say/0`).
pub fn presence(daemon: &Daemon, name: &str, installed: bool, devices: Value, last_call: Option<i64>) -> Value {
    let mut said = serde_json::to_value(daemon.status()).unwrap_or_default();
    let protocol: Value = serde_json::from_str(include_str!("../../../protocol.json")).expect("core/protocol.json");
    said.as_object_mut().expect("a status is an object").extend([
        ("version".into(), json!(daemon.build)),
        ("protocol".into(), protocol),
        ("name".into(), json!(name)),
        ("installed".into(), json!(installed)),
        ("devices".into(), devices),
        ("last_call".into(), json!(last_call)),
    ]);
    said
}
