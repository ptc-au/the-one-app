//! The network's relay (`client::relay`) and its tunnel's connector, run by this program for its server, where the
//! edge names this server to run it: here, not in the server's runtime, so it
//! goes on as one build of the server takes over from another and every device stays connected to it, where each
//! start dropped them all
//! for the 5 to 20 s they took to connect again (PTC, 4 Dec: every window "Can't reach your network" at each of 18
//! starts in two hours). A network's servers run on Linux, which alone runs it here; elsewhere a server runs it itself.

use super::*;

use client::relay::Relay;
use client::serve::RelayRun;
use iroh::SecretKey;
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

/// How long it waits before starting the connector again where it ended, as the server does
/// (`core/runtime/src/serve/tunnel.rs`).
const AGAIN: Duration = Duration::from_secs(5);

/// The relay this program runs for its server, if it does, and where what's connected to it is told the server. Each
/// build's server says what to run on its own output, so what one says waits for the last to be done
/// (`tokio::sync::Mutex`), where two said at once as one build took over from another, each started a relay, and the
/// connector of the first was left running (PTC, 4 Dec).
#[derive(Clone)]
pub(super) struct Relays {
    running: Arc<tokio::sync::Mutex<Option<Running>>>,
    told: UnboundedSender<Told>,
    address: String,
    key: SecretKey,
    /// The relay tunnel's token, from the server's environment.
    token: Option<String>,
}

/// The relay running, its connector, which stops once `stop` is sent or dropped, and what tells the server who's
/// connected.
struct Running {
    run: RelayRun,
    relay: Relay,
    stop: oneshot::Sender<()>,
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

    /// A build of the server said to run the relay, or to stop it (`Said::Relay`).
    pub(super) async fn said(&self, run: Option<RelayRun>) {
        let mut running = self.running.lock().await;
        match run {
            Some(run) if running.as_ref().map(|running| &running.run) != Some(&run) => {
                self.stop_running(&mut running).await;
                match self.start(run).await {
                    Ok(started) => *running = Some(started),
                    Err(error) => eprintln!("Couldn't run the network's relay: {error:#}"),
                }
            }
            Some(_) => {}
            None => self.stop_running(&mut running).await,
        }
    }

    /// What's told a build as it starts: the devices connected to the relay where it runs here.
    pub(super) async fn devices(&self) -> Told {
        let runs = self.running.lock().await.as_ref().map(|running| running.relay.runs()).unwrap_or_default();
        Told::RelayDevices { relay_devices: runs }
    }

    /// Stops the relay and its connector, where it runs, before this program runs another `one` in its place: what it
    /// started goes on through `exec` (POSIX `execve`), so a connector left running would pass the relay's tunnel on
    /// to a port nothing listens on any more, and Cloudflare would send devices there as to any other replica (4 Dec:
    /// 11 of PTC's 12 connectors were, so nearly every device's connection to the relay failed with 502).
    pub(super) async fn stop(&self) {
        self.stop_running(&mut *self.running.lock().await).await;
    }

    async fn start(&self, run: RelayRun) -> Result<Running> {
        let token = self.token.clone().context("the server's environment has no RELAY_TOKEN")?;
        let network = client::Network { address: self.address.clone(), token: run.token.clone() };
        let (relay, port) = client::relay::start(network, self.key.clone(), ([127, 0, 0, 1], 0).into()).await?;
        println!("This program runs the network's relay, on port {port}");
        let (stop, stopped) = oneshot::channel();
        let connector = tokio::spawn(connect(run.cloudflared.clone(), token, port, stopped, self.told.clone()));
        let (changed, told, devices) = (relay.changed.clone(), self.told.clone(), relay.devices.clone());
        let watcher = tokio::spawn(async move {
            loop {
                if told.send(Told::RelayDevices { relay_devices: client::relay::runs(&devices) }).is_err() {
                    return;
                }
                changed.notified().await;
            }
        });
        Ok(Running { run, relay, stop, connector, watcher })
    }

    async fn stop_running(&self, running: &mut Option<Running>) {
        if let Some(Running { relay, stop, connector, watcher, .. }) = running.take() {
            println!("This program no longer runs the network's relay");
            let _ = self.told.send(Told::RelayDevices { relay_devices: vec![] });
            watcher.abort();
            // The connector ends its `cloudflared` and waits for it to have ended.
            drop(stop);
            let _ = connector.await;
            tokio::spawn(async move {
                let _ = relay.server.shutdown().await;
            });
        }
    }
}

/// Runs the relay tunnel's connector, `cloudflared`, passing it to the relay on `port`, until `stopped` is sent or
/// dropped, when it ends it and waits for it to have ended: one that ends by itself is started again in `AGAIN`. The
/// first connection it registers is told the server (`Told::RelayRegistered`), as
/// `core/runtime/src/serve/tunnel.rs` waits for it too, and what it warns of is passed on.
async fn connect(cloudflared: String, token: String, port: u16, mut stopped: oneshot::Receiver<()>, told: UnboundedSender<Told>) {
    loop {
        let started = Command::new(&cloudflared)
            .args(["tunnel", "--no-autoupdate", "--loglevel", "info", "--grace-period", "5s", "run", "--url"])
            .arg(format!("http://127.0.0.1:{port}"))
            .env("TUNNEL_TOKEN", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn();
        match started {
            Ok(mut connector) => {
                let mut lines = tokio::io::BufReader::new(connector.stderr.take().expect("it was piped")).lines();
                let reading = async {
                    let mut registered = false;
                    while let Ok(Some(line)) = lines.next_line().await {
                        if line.contains("Registered tunnel connection") {
                            if !std::mem::replace(&mut registered, true) {
                                let _ = told.send(Told::RelayRegistered { relay_registered: true });
                            }
                        } else if line.contains(" WRN ") || line.contains(" ERR ") {
                            eprintln!("{line}");
                        }
                    }
                };
                tokio::select! {
                    () = reading => {
                        let ended = connector.wait().await;
                        eprintln!("cloudflared for the relay's tunnel ended ({ended:?}), so it's started again in {} s", AGAIN.as_secs());
                    }
                    _ = &mut stopped => {
                        let _ = connector.kill().await;
                        return;
                    }
                }
            }
            Err(error) => eprintln!("Couldn't run cloudflared for the relay's tunnel, so it's tried again in {} s: {error}", AGAIN.as_secs()),
        }
        tokio::select! {
            () = tokio::time::sleep(AGAIN) => {}
            _ = &mut stopped => return,
        }
    }
}
