//! The network's relay (`client::relay`) and its tunnel's connector, run by this program for its server, where the
//! edge names this server to run it (`OneCore.Tunnel`): here, not in the server's runtime, so it goes on as one build
//! of the server takes over from another and every device stays connected to it, where each start dropped them all
//! for the 5 to 20 s they took to connect again (PTC, 4 Dec: every window "Can't reach your network" at each of 18
//! starts in two hours). A network's servers run on Linux, which alone runs it here; elsewhere a server runs it itself.

use super::*;

use client::relay::Relay;
use client::serve::RelayRun;
use iroh::SecretKey;
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use tokio::task::JoinHandle;

/// The first build of the server that has this program run the network's relay where it's started with `ONE_RELAYS`
/// (`Said::Relay`): an older one runs it in its own runtime, so this program's is stopped before one starts.
pub(super) const RELAYS: u64 = 6907;

/// How long it waits before starting the connector again where it ended, as the server did (`OneCore.Tunnel`).
const AGAIN: Duration = Duration::from_secs(5);

/// The relay this program runs for its server, if it does, and where what's connected to it is told the server.
#[derive(Clone)]
pub(super) struct Relays {
    running: Arc<std::sync::Mutex<Option<Running>>>,
    told: UnboundedSender<Told>,
    address: String,
    key: SecretKey,
    /// The relay tunnel's token, from the server's environment.
    token: Option<String>,
}

struct Running {
    run: RelayRun,
    relay: Relay,
    connector: JoinHandle<()>,
    watcher: JoinHandle<()>,
}

impl Relays {
    /// None running yet, for the server at `address` whose folder is `here`: what it tells the server comes out of the
    /// receiver given with it.
    pub(super) fn new(here: &Here, address: &str) -> Result<(Self, UnboundedReceiver<Told>)> {
        let (told, telling) = unbounded_channel();
        let token = dotenvy::from_path_iter(here.folder.join("env"))
            .ok()
            .and_then(|given| given.filter_map(Result::ok).find(|(name, _)| name == "RELAY_TOKEN").map(|(_, token)| token))
            .or_else(|| env::var("RELAY_TOKEN").ok());
        let key = client::key(&here.folder.join("home/key"))?;
        Ok((Self { running: Arc::default(), told, address: address.to_owned(), key, token }, telling))
    }

    /// Whether a build of `build` is started with `ONE_RELAYS`, to have this program run the relay: one from before
    /// `RELAYS` runs it itself, and this program's is stopped first, as the network has one relay.
    pub(super) fn starting(&self, build: &str) -> bool {
        let relays = count(build) >= RELAYS;
        let runs = self.running.lock().expect("no relay panics").is_some();
        if !record::relay(runs, RelayHeard::Starting { runs_it_itself: !relays }) {
            self.stop();
        }
        relays
    }

    /// A build of the server said to run the relay, or to stop it (`Said::Relay`).
    pub(super) async fn said(&self, run: Option<RelayRun>) {
        let runs = self.running.lock().expect("no relay panics").as_ref().map(|running| running.run.clone());
        match (record::relay(runs.is_some(), RelayHeard::Said(run.is_some())), run) {
            (true, Some(run)) if runs.as_ref() != Some(&run) => {
                self.stop();
                if let Err(error) = self.start(run).await {
                    eprintln!("Couldn't run the network's relay: {error:#}");
                }
            }
            (true, _) => {}
            (false, _) => self.stop(),
        }
    }

    /// What's told a build as it starts: the devices connected to the relay where it runs here.
    pub(super) fn devices(&self) -> Told {
        let runs = self.running.lock().expect("no relay panics").as_ref().map(|running| running.relay.runs()).unwrap_or_default();
        Told::RelayDevices { relay_devices: runs }
    }

    async fn start(&self, run: RelayRun) -> Result<()> {
        let token = self.token.clone().context("the server's environment has no RELAY_TOKEN")?;
        let network = client::Network { address: self.address.clone(), token: run.token.clone() };
        let (relay, port) = client::relay::start(network, self.key.clone(), 0).await?;
        println!("This program runs the network's relay, on port {port}");
        let connector = tokio::spawn(connect(run.cloudflared.clone(), token, port));
        let (changed, told, devices) = (relay.changed.clone(), self.told.clone(), relay.devices.clone());
        let watcher = tokio::spawn(async move {
            loop {
                if told.send(Told::RelayDevices { relay_devices: client::relay::runs(&devices) }).is_err() {
                    return;
                }
                changed.notified().await;
            }
        });
        *self.running.lock().expect("no relay panics") = Some(Running { run, relay, connector, watcher });
        Ok(())
    }

    fn stop(&self) {
        if let Some(running) = self.running.lock().expect("no relay panics").take() {
            println!("This program no longer runs the network's relay");
            let _ = self.told.send(Told::RelayDevices { relay_devices: vec![] });
            let Running { relay, connector, watcher, .. } = running;
            // The connector's `cloudflared` is killed as its task, aborted, drops it.
            connector.abort();
            watcher.abort();
            tokio::spawn(async move {
                let _ = relay.server.shutdown().await;
            });
        }
    }
}

/// Runs the relay tunnel's connector, `cloudflared`, passing it to the relay on `port`, as long as it's wanted: one
/// that ends is started again in `AGAIN`.
async fn connect(cloudflared: String, token: String, port: u16) {
    loop {
        let started = Command::new(&cloudflared)
            .args(["tunnel", "--no-autoupdate", "--loglevel", "warn", "--grace-period", "5s", "run", "--url"])
            .arg(format!("http://127.0.0.1:{port}"))
            .env("TUNNEL_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .kill_on_drop(true)
            .spawn();
        match started {
            Ok(mut connector) => {
                let ended = connector.wait().await;
                eprintln!("cloudflared for the relay's tunnel ended ({ended:?}), so it's started again in {} s", AGAIN.as_secs());
            }
            Err(error) => eprintln!("Couldn't run cloudflared for the relay's tunnel, so it's tried again in {} s: {error}", AGAIN.as_secs()),
        }
        tokio::time::sleep(AGAIN).await;
    }
}
