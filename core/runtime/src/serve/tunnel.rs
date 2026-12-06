//! The server's connectors to its network's two Cloudflare Tunnels, as One Core's. The network's
//! tunnel passes what the edge sends its servers to this server's origin (`/server/call`): every server that takes
//! calls runs a replica of it, and Cloudflare sends each request to the closest one connected ("Deploy replicas"), so
//! a server is a replica only while it takes calls, and leaves first as it stops. The relay's tunnel passes the
//! network's relay (`client::relay`), which only the server the edge names runs: where the program keeping this server
//! running runs it (`ONE_RELAYS`), it's told to, so the relay goes on as the next build takes over; otherwise it runs
//! here. A network on one machine has no tunnels: its edge reaches the origin and the relay at the ports it gave them
//! (`ONE_ORIGIN_PORT`, `ONE_RELAY_PORT`, `tooling/network`), and so does the network's Cloudflare server, which its
//! Durable Object reaches with the container's own `fetch()` (`core/edge/server/worker.ts`): no connector runs in it.
use super::daemon::Daemon;
use super::presence::on_cloudflare;
use anyhow::{Context, Result};
use client::serve::RelayRun;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tokio::process::{Child, Command};

/// How long it waits before starting a connector that ended again.
const AGAIN: Duration = Duration::from_secs(5);

/// The cloudflared it runs, for each kind of machine, with its SHA-256, from Cloudflare's releases: One Core's pin.
const PIN: &str = include_str!("../../cloudflared.json");

pub struct Tunnel {
    /// Where the edge reaches it at its ports: a network on one machine, or the Cloudflare server, has no tunnels.
    direct: bool,
    /// The network tunnel's and relay tunnel's tokens (`TUNNEL_TOKEN`, `RELAY_TOKEN`).
    token: Option<String>,
    relay_token: Option<String>,
    /// The origin's port, which the network's tunnel passes requests to.
    origin: u16,
    /// Where cloudflared is kept, by its version.
    home: PathBuf,
    network: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    /// The relay, where it runs in this process, or whether the program runs it for this one.
    relay: tokio::sync::Mutex<Relay>,
}

enum Relay {
    None,
    /// The relay, and its tunnel's connector where it has one.
    Here(client::relay::Relay, Option<tokio::sync::oneshot::Sender<()>>),
    Program,
}

impl Tunnel {
    pub fn new(address: &str, origin: u16, home: &Path) -> Tunnel {
        let direct = on_cloudflare() || url::Url::parse(address).is_ok_and(|u| matches!(u.host_str(), Some("localhost" | "127.0.0.1")));
        Tunnel {
            direct,
            token: std::env::var("TUNNEL_TOKEN").ok(),
            relay_token: std::env::var("RELAY_TOKEN").ok(),
            origin,
            home: home.to_owned(),
            network: Mutex::default(),
            relay: tokio::sync::Mutex::new(Relay::None),
        }
    }

    /// Joins the network's tunnel while it `takes` calls, and leaves it once it doesn't: cloudflared, stopped, takes
    /// itself off the tunnel at once, and finishes what it passed on within its grace period.
    pub fn takes(&self, takes: bool) {
        let mut network = self.network.lock().unwrap();
        if takes == network.is_some() || self.direct {
            return;
        }
        if !takes {
            network.take();
            eprintln!("This server left the network's tunnel");
            return;
        }
        let Some(token) = self.token.clone() else {
            eprintln!("The server's environment has no TUNNEL_TOKEN, so the edge can't reach it");
            return;
        };
        let (stop, stopped) = tokio::sync::oneshot::channel();
        *network = Some(stop);
        tokio::spawn(connect(self.home.clone(), token, self.origin, stopped));
    }

    /// Runs the network's relay, where the edge names this server to, or stops it, as the edge names another: told by
    /// the program where it runs it, or here. Gives whether it started it just now.
    pub async fn relay(&self, run: bool, daemon: Option<&Daemon>, network: &client::Network, key: &iroh::SecretKey) -> bool {
        let mut relay = self.relay.lock().await;
        let was = std::mem::discriminant(&*relay);
        match (&*relay, run) {
            (Relay::None, true) => match daemon.filter(|d| d.relays && !self.direct) {
                Some(daemon) => match program(&self.home).await {
                    Ok(cloudflared) => {
                        daemon.relay(Some(RelayRun { token: network.token.clone(), cloudflared: cloudflared.display().to_string() }));
                        *relay = Relay::Program;
                    }
                    Err(e) => eprintln!("Couldn't fetch cloudflared for the network's relay: {e:#}"),
                },
                None => {
                    let port = if on_cloudflare() { super::presence::CLOUDFLARE_RELAY_PORT } else { std::env::var("ONE_RELAY_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(0) };
                    // The Cloudflare server's container is reached at its address, not its loopback.
                    let host = if on_cloudflare() { [0, 0, 0, 0] } else { [127, 0, 0, 1] };
                    match client::relay::start(network.clone(), key.clone(), (host, port).into()).await {
                        Ok((running, port)) => {
                            eprintln!("This server runs the network's relay, on port {port}");
                            let connector = (!self.direct).then(|| {
                                let (stop, stopped) = tokio::sync::oneshot::channel();
                                let token = self.relay_token.clone().unwrap_or_default();
                                tokio::spawn(connect(self.home.clone(), token, port, stopped));
                                stop
                            });
                            *relay = Relay::Here(running, connector);
                        }
                        Err(e) => eprintln!("Couldn't run the network's relay: {e:#}"),
                    }
                }
            },
            (Relay::Program, false) => {
                if let Some(daemon) = daemon {
                    daemon.relay(None);
                }
                *relay = Relay::None;
            }
            (Relay::Here(..), false) => {
                if let Relay::Here(running, _connector) = std::mem::replace(&mut *relay, Relay::None) {
                    let _ = running.server.shutdown().await;
                }
            }
            _ => {}
        }
        run && was != std::mem::discriminant(&*relay)
    }

    /// The runs of clients connected to the relay where it runs in this process.
    pub async fn devices(&self) -> Vec<(String, String, Option<bool>)> {
        match &*self.relay.lock().await {
            Relay::Here(running, _) => running.runs(),
            _ => vec![],
        }
    }
}

/// Runs cloudflared for the tunnel whose token is `token`, passing it to `port`, until `stopped` is sent or dropped;
/// one that ends by itself is started again in `AGAIN`.
async fn connect(home: PathBuf, token: String, port: u16, mut stopped: tokio::sync::oneshot::Receiver<()>) {
    loop {
        let started: Result<Child> = async {
            Command::new(program(&home).await?)
                .args(["tunnel", "--no-autoupdate", "--loglevel", "info", "--grace-period", "5s", "run", "--url"])
                .arg(format!("http://127.0.0.1:{port}"))
                .env("TUNNEL_TOKEN", &token)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .kill_on_drop(true)
                .spawn()
                .context("cloudflared couldn't be run")
        }
        .await;
        match started {
            Ok(mut connector) => tokio::select! {
                ended = connector.wait() => eprintln!("cloudflared ended ({ended:?}), so it's started again in {} s", AGAIN.as_secs()),
                _ = &mut stopped => {
                    // Stopped as cloudflared is, by SIGTERM: it leaves the tunnel, which Cloudflare then answers 530 for
                    // at once, and ends once what it passed on is done, within its grace period. A kill left the
                    // connections to be found dead, and the edge's calls went to the replica for seconds, then got 502
                    // (6 Dec, personal: 3.7 s) before the Cloudflare server heard no server was here.
                    #[cfg(unix)]
                    if let Some(pid) = connector.id() {
                        unsafe { libc::kill(pid as i32, libc::SIGTERM) };
                        let _ = connector.wait().await;
                    }
                    let _ = connector.kill().await;
                    return;
                }
            },
            Err(e) => eprintln!("{e:#}, so it's tried again in {} s", AGAIN.as_secs()),
        }
        tokio::select! {
            () = tokio::time::sleep(AGAIN) => {}
            _ = &mut stopped => return,
        }
    }
}

/// cloudflared, kept in the server's home by its version, fetched once and checked against its pin.
async fn program(home: &Path) -> Result<PathBuf> {
    let pin: serde_json::Value = serde_json::from_str(PIN)?;
    let version = pin["version"].as_str().context("a pinned version")?;
    let build = &pin["builds"][std::env::consts::ARCH];
    let (name, sha256) = (build["file"].as_str().context("a build for this machine")?, build["sha256"].as_str().unwrap_or_default());
    let path = home.join("cloudflared").join(version);
    if !path.exists() {
        let url = format!("https://github.com/cloudflare/cloudflared/releases/download/{version}/{name}");
        let body = client::web()?.get(&url).send().await?.error_for_status()?.bytes().await?;
        anyhow::ensure!(hex::encode(Sha256::digest(&body)) == sha256, "{url} isn't the cloudflared it should be");
        std::fs::create_dir_all(path.parent().context("a folder")?)?;
        let part = path.with_extension("part");
        std::fs::write(&part, &body)?;
        #[cfg(unix)]
        std::fs::set_permissions(&part, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
        std::fs::rename(part, &path)?;
    }
    Ok(path)
}
