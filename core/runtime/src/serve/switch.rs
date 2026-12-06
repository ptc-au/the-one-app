//! Which server a network runs, One Core's or the runtime's, and its data moved to the runtime once as it switches.
//!
//! `network/server` says which, `{"runs": "runtime" | "elixir", "at": <when it was set, ms>}`, none for One Core's:
//! the program keeping each server running reads it before each start (`clients/cli/src/serving/daemon.rs`), and
//! starts one kind only once none of the network's servers is ready on the other, so both never serve at once. A switch
//! is a restart of each server. The first runtime server to start after a switch to it moves One Core's data
//! (`convert network`) while none runs, and writes `runtime/switched` with the switch's `at`, so the others, and its
//! own later starts, don't again; a switch back to One Core and on to the runtime again moves it again, as One Core's
//! data is the one written meanwhile. One server converts at a time: the first to write `runtime/converting` for the
//! switch, which the others wait on. The network's Cloudflare server, which wakes while the main server restarts onto
//! the switch, never takes the conversion, nor keeps it, while another of the network's servers is here (`Others`).
use super::daemon::Daemon;
use crate::database::bucket::{BucketStore, S3Bucket, WriteStatus};
use anyhow::{Context, Result};
use client::serve::Said;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

pub const SERVER: &str = "network/server";
const SWITCHED: &str = "runtime/switched";
const CONVERTING: &str = "runtime/converting";

/// How often a server waiting on another's conversion, or converting, says it's waiting, so the program gives it
/// its time to start again (`Said::Waiting`).
const WAITING: Duration = Duration::from_secs(10);

/// Whether this is the network's Cloudflare server (`core/edge/server`), which its Durable Object starts with `ONE_CLOUDFLARE`.
pub fn on_cloudflare() -> bool {
    std::env::var("ONE_CLOUDFLARE").is_ok_and(|value| value == "1")
}

/// How recently a server that isn't connected was seen, in milliseconds, for it to be coming back (`OneCore.Servers`'s `@left`).
const LEFT: i64 = 60_000;

/// What the edge says of the network's servers other than this one: whether one is ready, and whether one is here, as
/// ready, starting or stopping, connected, or seen within `LEFT`, which one restarting onto an update or a switch is.
pub struct Others {
    pub ready: bool,
    pub here: bool,
    /// The servers that aren't here, or are aside (a Cloudflare server takes no calls): a database whose lease one holds is taken over.
    pub gone: Vec<String>,
}

/// What the edge says of the servers `listed`, but for `me`, as the server whose key is `key` asks (`core/edge/relay/presence.ts`).
pub async fn others(network: &client::Network, key: &::iroh::SecretKey, listed: &[String], me: &str) -> Result<Others> {
    let keys: Vec<&str> = listed.iter().map(String::as_str).filter(|listed| *listed != me).collect();
    if keys.is_empty() {
        return Ok(Others { ready: false, here: false, gone: vec![] });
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
        here: keys.iter().map(at).any(|at| here(&at)),
        gone: keys.iter().filter(|key| !here(&at(key)) || at(key)["server_ready_reason"] == "aside").map(|key| key.to_string()).collect(),
    })
}

fn read(bucket: &S3Bucket, key: &str) -> Result<Value> {
    Ok(bucket.read(key)?.and_then(|(b, _)| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null))
}

/// How a server reaches the network's edge before it can report as a server (`Lifecycle`): to say it's starting while it
/// waits on or moves the network's data, which is how the network's Cloudflare server sees it's here and leaves that to it.
pub struct Edge<'a> {
    pub network: &'a client::Network,
    pub key: &'a ::iroh::SecretKey,
    pub name: &'a str,
    /// The build it says it is.
    pub build: &'a str,
    pub installed: bool,
}

impl Edge<'_> {
    async fn says(&self, daemon: &Daemon) {
        let said = super::daemon::presence(daemon, self.build, self.name, self.installed, json!({}), None).to_string();
        let path = "/presence";
        let sent = async {
            let mut request = client::web()?.post(format!("{}{path}", self.network.address.trim_end_matches('/'))).body(said.clone());
            for (name, value) in self.network.signed(self.key, path, &said)? {
                request = request.header(name, value);
            }
            request.timeout(Duration::from_secs(10)).send().await?.error_for_status()?;
            anyhow::Ok(())
        };
        if let Err(why) = sent.await {
            eprintln!("Couldn't say at the edge that this server is starting, so it's said again: {why:#}");
        }
    }
}

/// Returns once the network's data is the runtime's for the switch `network/server` says: moved by this server, the
/// key `me`, running `convert` in the folder `work` with `args`, or by another. A network not switched by
/// `network/server`, as one being built with the runtime beside One Core, isn't converted. A Cloudflare server, given how to ask
/// the edge, leaves the conversion to another of the network's servers that's here, and hands it back as one comes
/// while it converts: it's moved again by whoever takes it.
pub async fn converted(
    bucket: &S3Bucket,
    daemon: &Daemon,
    me: &str,
    convert: &Path,
    work: &Path,
    args: &[(&str, String)],
    edge: &Edge<'_>,
) -> Result<()> {
    let yields = || async {
        if !on_cloudflare() {
            return anyhow::Ok(false);
        }
        let listed: Vec<String> = serde_json::from_value(read(bucket, "network/servers")?).unwrap_or_default();
        Ok(others(edge.network, edge.key, &listed, me).await?.here)
    };
    let server = read(bucket, SERVER)?;
    if server["runs"] != "runtime" {
        return Ok(());
    }
    let at = &server["at"];
    loop {
        if read(bucket, SWITCHED)?["at"] == *at {
            return Ok(());
        }
        edge.says(daemon).await;
        if yields().await? {
            daemon.say(&Said::Waiting { why: "another of the network's servers is here, so this Cloudflare server leaves moving the data to the runtime to it".into() });
            tokio::time::sleep(WAITING).await;
            continue;
        }
        let claim = json!({ "server": me, "at": at });
        let claimed = match bucket.write_if_absent(CONVERTING, claim.to_string().as_bytes())? {
            WriteStatus::Exists => {
                let was = read(bucket, CONVERTING)?;
                // A claim of this server's, as one that stopped part-way, or of an earlier switch, is taken over.
                (was["server"] == me || was["at"] != *at) && {
                    bucket.write(CONVERTING, claim.to_string().as_bytes())?;
                    true
                }
            }
            _ => true,
        };
        // A server's claim is its own as it starts again, and two of its starts can run at once, as its program tries
        // a newer build and then the one before: of those, one converts in its folder at a time (flock(2)).
        std::fs::create_dir_all(work)?;
        let lock = std::fs::File::create(work.join("lock"))?;
        if !claimed || !lock.try_lock().is_ok() {
            daemon.say(&Said::Waiting { why: "another of the network's servers is moving its data to the runtime".into() });
            tokio::time::sleep(WAITING).await;
            continue;
        }
        // `convert network` refuses a network that's switched: this switch's data is moved from One Core's again.
        bucket.remove(SWITCHED)?;
        let mut converting = tokio::process::Command::new(convert);
        converting.arg("network").arg("--work").arg(work).args(args.iter().flat_map(|(flag, value)| [*flag, value.as_str()]));
        // What it says goes to the log, as this server's stdout is what it says to its program (`Said`).
        converting.stdout(std::io::stderr());
        // It stops with this server, which its program may stop at any time (prctl(2)): a server runs on Linux, which
        // alone has it, and a device's program carries this code too.
        // SAFETY: prctl is async-signal-safe and touches no memory of this process.
        #[cfg(target_os = "linux")]
        unsafe {
            converting.pre_exec(|| match libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            });
        }
        let mut converting = converting.kill_on_drop(true).spawn().with_context(|| format!("{} couldn't be run", convert.display()))?;
        let ended = loop {
            tokio::select! {
                ended = converting.wait() => break Some(ended?),
                () = tokio::time::sleep(WAITING) => {
                    daemon.say(&Said::Waiting { why: "moving the network's data to the runtime".into() });
                    edge.says(daemon).await;
                    if yields().await? {
                        break None;
                    }
                }
            }
        };
        let Some(ended) = ended else {
            // Another server is here: this one stops, and its claim goes so that one takes the conversion.
            converting.kill().await?;
            bucket.remove(CONVERTING)?;
            continue;
        };
        anyhow::ensure!(ended.success(), "moving the network's data to the runtime failed ({ended}), so it's moved again as this server starts again");
        bucket.write(SWITCHED, json!({ "at": at, "server": me }).to_string().as_bytes())?;
        bucket.remove(CONVERTING)?;
        return Ok(());
    }
}
