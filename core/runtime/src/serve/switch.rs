//! Which server a network runs, One Core's or the runtime's, and its data moved to the runtime once as it switches.
//!
//! `network/server` says which, `{"runs": "runtime" | "elixir", "at": <when it was set, ms>}`, none for One Core's:
//! the program keeping each server running reads it before each start (`clients/cli/src/serving/daemon.rs`), and
//! starts one kind only once none of the network's servers is ready on the other, so both never serve at once. A switch
//! is a restart of each server. The first runtime server to start after a switch to it moves One Core's data
//! (`convert network`) while none runs, and writes `runtime/switched` with the switch's `at`, so the others, and its
//! own later starts, don't again; a switch back to One Core and on to the runtime again moves it again, as One Core's
//! data is the one written meanwhile. One server converts at a time: the first to write `runtime/converting` for the
//! switch, which the others wait on.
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

fn read(bucket: &S3Bucket, key: &str) -> Result<Value> {
    Ok(bucket.read(key)?.and_then(|(b, _)| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null))
}

/// Returns once the network's data is the runtime's for the switch `network/server` says: moved by this server, the
/// key `me`, running `convert` in the folder `work` with `args`, or by another. A network not switched by
/// `network/server`, as one being built with the runtime beside One Core, isn't converted.
pub async fn converted(
    bucket: &S3Bucket,
    daemon: &Daemon,
    me: &str,
    convert: &Path,
    work: &Path,
    args: &[(&str, String)],
) -> Result<()> {
    let server = read(bucket, SERVER)?;
    if server["runs"] != "runtime" {
        return Ok(());
    }
    let at = &server["at"];
    loop {
        if read(bucket, SWITCHED)?["at"] == *at {
            return Ok(());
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
            daemon.say(&Said::Waiting {
                why: "another of the network's servers is moving its data to the runtime".into(),
            });
            tokio::time::sleep(WAITING).await;
            continue;
        }
        // `convert network` refuses a network that's switched: this switch's data is moved from One Core's again.
        bucket.remove(SWITCHED)?;
        let mut converting = tokio::process::Command::new(convert);
        converting
            .arg("network")
            .arg("--work")
            .arg(work)
            .args(args.iter().flat_map(|(flag, value)| [*flag, value.as_str()]));
        // What it says goes to the log, as this server's stdout is what it says to its program (`Said`).
        converting.stdout(std::io::stderr());
        // It stops with this server, which its program may stop at any time (prctl(2)).
        // SAFETY: prctl is async-signal-safe and touches no memory of this process.
        unsafe {
            converting.pre_exec(|| match libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            });
        }
        let mut converting =
            converting.kill_on_drop(true).spawn().with_context(|| format!("{} couldn't be run", convert.display()))?;
        let ended = loop {
            tokio::select! {
                ended = converting.wait() => break ended?,
                () = tokio::time::sleep(WAITING) => daemon.say(&Said::Waiting { why: "moving the network's data to the runtime".into() }),
            }
        };
        anyhow::ensure!(
            ended.success(),
            "moving the network's data to the runtime failed ({ended}), so it's moved again as this server starts again"
        );
        bucket.write(SWITCHED, json!({ "at": at, "server": me }).to_string().as_bytes())?;
        bucket.remove(CONVERTING)?;
        return Ok(());
    }
}
