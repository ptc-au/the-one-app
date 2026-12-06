//! `env.CONTAINER`: an app's container, run on this server with Podman as the user the server runs as (rootless):
//! built from a folder of the app with a `Dockerfile`, started on the first
//! `start`, its `EXPOSE` port published on this machine's loopback only, and stopped once nobody has started it for its
//! idle time. Each is named and labelled for the server that runs it (`one.server`), since another server on the same
//! machine shares its Podman, and one a server before this one left is removed as this one starts, beside it.
//!
//! On the network's Cloudflare server, which has no Podman, it's a Cloudflare Container of its own instead, asked of
//! `http://10.0.0.9` (`core/edge/server/apps.ts`), from the image the folder's `published.json` names, as the
//! network's bucket keeps it (`containers/built/<its hash>`, `{"id", "port"}`, written as the app is deployed: `serve/images.rs`) and the edge's deploy adds it
//! (`app-<id>`). Cloudflare stops it once it's idle.
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::database::bucket::{BucketStore, S3Bucket};
use crate::serve::presence::on_cloudflare;

/// How long a container nobody starts stays up, unless `start` says.
const IDLE: Duration = Duration::from_secs(600);
/// How long one may take to answer on its port after it starts.
const READY: Duration = Duration::from_secs(120);
/// How long one Podman command may take, which stopping a container (`--time 60`) is most of, and building an image
/// all of its own: a command that takes longer is killed and fails, so a start that can't finish says why, where one
/// that hung kept the app's alarm waiting on it for as long as the server ran (personal's GreptimeDB, 6 Dec).
const STEP: Duration = Duration::from_secs(120);
const BUILD: Duration = Duration::from_secs(20 * 60);

struct Up {
    url: String,
    image: String,
    used: Instant,
    idle: Duration,
}

pub struct Containers {
    server: String,
    up: Arc<Mutex<HashMap<String, Up>>>,
    /// The network's bucket, at whose root the Cloudflare server finds an image, where the edge's deploy takes it from.
    bucket: Arc<S3Bucket>,
}

/// Where the Cloudflare server's container reaches the apps' containers (`core/edge/server/apps.ts`).
const CLOUDFLARE: &str = "http://10.0.0.9";

/// Asks the Cloudflare server's Worker of the apps' containers `path` with `body`: its answer, or why it didn't.
async fn cloudflare(path: &str, body: serde_json::Value) -> Result<String, String> {
    let didnt = |why: String| format!("The app's container didn't {} on Cloudflare: {why}", &path[1..]);
    let answer = reqwest::Client::new()
        .post(format!("{CLOUDFLARE}{path}"))
        .json(&body)
        .timeout(READY + Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| didnt(e.to_string()))?;
    let ok = answer.status().is_success();
    let text = answer.text().await.map_err(|e| didnt(e.to_string()))?;
    if ok { Ok(text) } else { Err(didnt(text)) }
}

async fn podman(args: &[&str], env: &BTreeMap<String, String>) -> Result<String, String> {
    let limit = if args[0] == "build" { BUILD } else { STEP };
    let out = tokio::time::timeout(
        limit,
        Command::new("podman").args(args).envs(env).env_remove("NOTIFY_SOCKET").kill_on_drop(true).output(),
    )
    .await
    .map_err(|_| format!("podman {} didn't finish within {limit:?}", args[0]))?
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
    /// For the server whose key is `server`: removes the containers a server of that key left running before, each
    /// given 60 s to stop (as an idle one is), which an app uses to save what's only on the container's disk (GreptimeDB
    /// flushes its write-ahead log to its bucket, `apps/greptimedb/server/image/entrypoint.sh`), and stops each of its
    /// own once it's idle.
    pub fn new(server: &str, bucket: Arc<S3Bucket>) -> Self {
        if on_cloudflare() {
            return Self { server: server.into(), up: Arc::default(), bucket };
        }
        let label = format!("label=one.server={server}");
        let left = std::process::Command::new("podman").args(["ps", "--all", "--quiet", "--filter", &label]).output();
        let left: Vec<String> = left
            .map(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().map(Into::into).collect())
            .unwrap_or_default();
        // Each may take its whole 60 s to stop, as one whose Podman helper was killed with the server's unit does, so
        // the server starts beside them: the 60 s a start has to say it's running (`one serve run`) was spent on one,
        // twice, as personal's main server started again (6 Dec). An app's own container is removed by name as it
        // starts (`start`), which waits for it, so it never runs beside the one it replaces.
        std::thread::spawn(move || {
            for id in left {
                let _ = std::process::Command::new("podman").args(["rm", "--force", "--time", "60", &id]).output();
            }
        });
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
        Self { server: server.into(), up, bucket }
    }

    fn name(&self, app: &str, path: &str) -> String {
        let path: String = path.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        format!("one-runtime-{}-{app}-{path}", &self.server[..self.server.len().min(8)])
    }

    /// `start`: the container of the app's folder `path` (under `folder`, the app's code) up, with `env`, at most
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
        if on_cloudflare() {
            return self.on_cloudflare(&name, &context, env, memory, idle).await;
        }
        let dockerfile = std::fs::read_to_string(context.join("Dockerfile")).map_err(|e| e.to_string())?;
        let port = exposed(&dockerfile).ok_or_else(|| format!("{path}/Dockerfile says no port (EXPOSE)"))?;
        let image = format!("localhost/one-runtime-{app}:{}", hashed(&context).map_err(|e| e.to_string())?);
        let mut up = self.up.lock().await;
        // One that stopped by itself (its process ended, and `--rm` removed it) is started again, where it isn't answering.
        if let Some(u) = up.get_mut(&name).filter(|u| u.image == image) {
            if tokio::net::TcpStream::connect(u.url.trim_start_matches("http://")).await.is_ok() {
                u.used = Instant::now();
                return Ok(u.url.clone());
            }
        }
        let none = BTreeMap::new();
        if podman(&["image", "exists", &image], &none).await.is_err() {
            podman(&["build", "--quiet", "--tag", &image, &context.to_string_lossy()], &none).await?;
            // The app's images of its earlier code go: nothing else removes them, and each is hundreds of MB. Podman
            // refuses one a container uses (another server's, on this machine), which stays until that one's gone.
            let earlier = format!("reference=localhost/one-runtime-{app}");
            for tag in podman(&["images", "--filter", &earlier, "--format", "{{.Repository}}:{{.Tag}}"], &none).await?.lines() {
                if tag != image {
                    let _ = podman(&["rmi", tag], &none).await;
                }
            }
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

    /// `start` on the Cloudflare server: its address once Cloudflare has it up.
    async fn on_cloudflare(
        &self,
        name: &str,
        context: &Path,
        env: BTreeMap<String, String>,
        memory: Option<u64>,
        idle: Option<u64>,
    ) -> Result<String, String> {
        let published = std::fs::read(context.join("published.json")).map_err(|_| {
            format!("{} has no published image (published.json), which the Cloudflare server runs", context.display())
        })?;
        let hash = serde_json::from_slice::<serde_json::Value>(&published).map_err(|e| e.to_string())?["hash"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        let (bucket, key) = (self.bucket.clone(), format!("containers/built/{hash}"));
        let built = tokio::task::spawn_blocking(move || bucket.read(&key)).await.map_err(|e| e.to_string())?;
        let (built, _) = built.map_err(|e| e.to_string())?.ok_or_else(|| {
            format!("The network's bucket has no image built from {} yet, which the Cloudflare server runs", context.display())
        })?;
        let built: serde_json::Value = serde_json::from_slice(&built).map_err(|e| e.to_string())?;
        let id = built["id"].as_str().unwrap_or_default();
        let mut start = serde_json::json!({
            "name": name,
            "image": format!("app-{}", &id[..id.len().min(16)]),
            "port": built["port"],
            "env": env,
        });
        if let Some(m) = memory {
            start["memory"] = m.into();
        }
        if let Some(i) = idle {
            start["idle"] = i.into();
        }
        cloudflare("/start", start).await?;
        Ok(format!("{CLOUDFLARE}/c/{name}"))
    }

    /// `stop`: the container of the app's folder `path` stopped now, if it runs.
    pub async fn stop(&self, app: &str, path: &str) -> Result<(), String> {
        let name = self.name(app, path);
        if on_cloudflare() {
            return cloudflare("/stop", serde_json::json!({ "name": name })).await.map(|_| ());
        }
        if self.up.lock().await.remove(&name).is_some() {
            podman(&["rm", "--force", "--time", "60", &name], &BTreeMap::new()).await?;
        }
        Ok(())
    }
}
