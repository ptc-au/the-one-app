//! `env.CONTAINER`: an app's container, run on this server with Podman as the user the server runs as (rootless), as
//! One Core's `OneCore.Container.Podman` does: built from a folder of the app with a `Dockerfile`, started on the first
//! `start`, its `EXPOSE` port published on this machine's loopback only, and stopped once nobody has started it for its
//! idle time. Each is named and labelled for the server that runs it (`one.server`), since another server on the same
//! machine shares its Podman, and one a server before this one left is removed as this one starts.
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;

/// How long a container nobody starts stays up, unless `start` says.
const IDLE: Duration = Duration::from_secs(600);
/// How long one may take to answer on its port after it starts.
const READY: Duration = Duration::from_secs(120);

struct Up {
    url: String,
    image: String,
    used: Instant,
    idle: Duration,
}

pub struct Containers {
    server: String,
    up: Arc<Mutex<HashMap<String, Up>>>,
}

async fn podman(args: &[&str], env: &BTreeMap<String, String>) -> Result<String, String> {
    let out = Command::new("podman")
        .args(args)
        .envs(env)
        .env_remove("NOTIFY_SOCKET")
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => {
                "This server can't run the app's container: Podman isn't installed, which is all a server needs for one"
                    .to_string()
            }
            _ => e.to_string(),
        })?;
    if !out.status.success() {
        let said = String::from_utf8_lossy(&out.stderr);
        return Err(format!("podman {} failed: {}", args[0], said.trim().lines().last().unwrap_or_default()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The port a `Dockerfile` says its program listens on (`EXPOSE`).
fn exposed(dockerfile: &str) -> Option<u16> {
    dockerfile.lines().find_map(|l| l.trim().strip_prefix("EXPOSE ")?.split(['/', ' ']).next()?.parse().ok())
}

/// A hash of what's in a folder, names and bytes, which names the image built from it.
fn hashed(folder: &Path) -> std::io::Result<String> {
    let mut paths = vec![];
    let mut todo = vec![folder.to_path_buf()];
    while let Some(dir) = todo.pop() {
        for e in std::fs::read_dir(dir)? {
            let p = e?.path();
            if p.is_dir() { todo.push(p) } else { paths.push(p) }
        }
    }
    paths.sort();
    let mut h = Sha256::new();
    for p in paths {
        h.update(p.strip_prefix(folder).unwrap_or(&p).to_string_lossy().as_bytes());
        h.update(std::fs::read(&p)?);
    }
    Ok(hex::encode(&h.finalize()[..8]))
}

impl Containers {
    /// For the server whose key is `server`: removes the containers a server of that key left running before, and
    /// stops each of its own once it's idle.
    pub fn new(server: &str) -> Self {
        let label = format!("label=one.server={server}");
        let left = std::process::Command::new("podman").args(["ps", "--all", "--quiet", "--filter", &label]).output();
        for id in left.map(|o| String::from_utf8_lossy(&o.stdout).to_string()).unwrap_or_default().split_whitespace() {
            let _ = std::process::Command::new("podman").args(["rm", "--force", "--time", "0", id]).output();
        }
        let up: Arc<Mutex<HashMap<String, Up>>> = Arc::default();
        let watched = Arc::downgrade(&up);
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    let Some(up) = watched.upgrade() else { return };
                    let idle: Vec<String> = up
                        .lock()
                        .await
                        .iter()
                        .filter(|(_, u)| u.used.elapsed() > u.idle)
                        .map(|(n, _)| n.clone())
                        .collect();
                    for name in idle {
                        up.lock().await.remove(&name);
                        let _ = podman(&["rm", "--force", "--time", "60", &name], &BTreeMap::new()).await;
                    }
                }
            });
        }
        Self { server: server.into(), up }
    }

    fn name(&self, app: &str, path: &str) -> String {
        let path: String = path.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        format!("one-runtime-{}-{app}-{path}", &self.server[..self.server.len().min(8)])
    }

    /// `start`: the container of the app's folder `path` (under `folder`, the app's `v8/`) up, with `env`, at most
    /// `memory` bytes, and stopped once it's `idle` milliseconds unused: its address, `http://127.0.0.1:<port>`.
    pub async fn start(
        &self,
        app: &str,
        folder: &Path,
        path: &str,
        env: BTreeMap<String, String>,
        memory: Option<u64>,
        idle: Option<u64>,
    ) -> Result<String, String> {
        let name = self.name(app, path);
        let context = folder.join(path);
        if path.split('/').any(|p| p == "..") || !context.join("Dockerfile").is_file() {
            return Err(format!("{path} isn't a folder of {app} with a Dockerfile"));
        }
        let dockerfile = std::fs::read_to_string(context.join("Dockerfile")).map_err(|e| e.to_string())?;
        let port = exposed(&dockerfile).ok_or_else(|| format!("{path}/Dockerfile says no port (EXPOSE)"))?;
        let image = format!("localhost/one-runtime-{app}:{}", hashed(&context).map_err(|e| e.to_string())?);
        let mut up = self.up.lock().await;
        if let Some(u) = up.get_mut(&name).filter(|u| u.image == image) {
            u.used = Instant::now();
            return Ok(u.url.clone());
        }
        let none = BTreeMap::new();
        if podman(&["image", "exists", &image], &none).await.is_err() {
            podman(&["build", "--quiet", "--tag", &image, &context.to_string_lossy()], &none).await?;
        }
        let _ = podman(&["rm", "--force", "--time", "60", &name], &none).await;
        let env =
            BTreeMap::from([("PORT".to_string(), port.to_string())]).into_iter().chain(env).collect::<BTreeMap<_, _>>();
        let label = format!("one.server={}", self.server);
        let publish = format!("127.0.0.1::{port}");
        let mut args = vec!["run", "--detach", "--rm", "--name", &name, "--label", &label, "--publish", &publish];
        let memory = memory.map(|m| m.to_string());
        if let Some(m) = &memory {
            args.extend(["--memory", m, "--memory-swap", m]);
        }
        // Each passed on from Podman's own environment (`--env NAME`), so no value is in a command line.
        for k in env.keys() {
            args.extend(["--env", k]);
        }
        args.push(&image);
        podman(&args, &env).await?;
        let at = podman(&["port", &name, &format!("{port}/tcp")], &none).await?;
        let url = format!("http://{}", at.lines().next().unwrap_or_default());
        let address = at.lines().next().unwrap_or_default().to_string();
        let started = Instant::now();
        while tokio::net::TcpStream::connect(&address).await.is_err() {
            if started.elapsed() > READY {
                let _ = podman(&["rm", "--force", "--time", "0", &name], &none).await;
                return Err(format!("{app}'s container didn't answer on its port within {READY:?}"));
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let idle = idle.map_or(IDLE, Duration::from_millis);
        up.insert(name, Up { url: url.clone(), image, used: Instant::now(), idle });
        Ok(url)
    }

    /// `stop`: the container of the app's folder `path` stopped now, if it runs.
    pub async fn stop(&self, app: &str, path: &str) -> Result<(), String> {
        let name = self.name(app, path);
        if self.up.lock().await.remove(&name).is_some() {
            podman(&["rm", "--force", "--time", "60", &name], &BTreeMap::new()).await?;
        }
        Ok(())
    }
}
