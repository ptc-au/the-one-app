//! This device as one of its network's servers. Three state machines, each the one place its state changes:
//!
//! - `server_membership` (`ServerMembership`), whether it's a server: inactive, then joining (`one serve on`:
//!   registering, downloading, installing, starting) until it answers by its key, then active, then leaving
//!   (`one serve off`: draining, deregistering, uninstalling), then inactive again. Either that fails goes back to
//!   where it started, undoing what it did, and says why, as does either that nothing is doing any more, as one the
//!   machine went off during, whichever of this program's starts on the device comes first (`settle`).
//! - `server_daemon_status`, the program the system keeps running (`one serve run`): starting until the server answers
//!   by its key, running, stopping, stopped. Restarts and their back-off are the system's: a systemd user unit
//!   (`system`). This program only ends, non-zero where it failed. A server runs on Linux only.
//! - `server_update_status` (`ServerUpdateStatus`), while it's active: up to date, downloading the latest server
//!   build and `one` together and checking the build starts (`prepare`), checked, verifying the pair once it's told
//!   to go (`go`), which is starting both in the server's place, or, where the build's code is the one running's and
//!   `one` stays, the server taking it in place (`switch`), and up to date again,
//!   kept or gone back. Its network's updater (`core/edge/updater/updater.ts`) decides when, one server at a time.
//!   A build is started only by the `one` the record pairs it with.
//!
//! ```text
//! server_membership:
//!   inactive ─serve on─► joining (registering → downloading → installing → starting) ─answers─► active
//!                          └─fails, or cut short─► inactive, off the list, nothing left (undo_joining)
//!   active ─serve off─► leaving (draining → deregistering → uninstalling) ─► inactive, nothing left
//!                          └─fails, or cut short─► active, back on the list, run by the system (undo_leaving)
//!   cut short: settled by this program's first start on the device, unit or not (`settle`): `serve run`,
//!   `serve on`, `serve off` (which then leaves again), `update`, the app; joining at starting is `serve run`'s
//!
//! server_update_status:
//!   up to date ─prepare─► downloading (the build, and `one` beside this one, as the server lists them) ─► checking, in
//!     one VM of the build
//!     ─► checked ─go─► verifying: starting (the new `one` put in place) ─said at the edge─► up to date on the new pair
//!                                                 └─doesn't─► up to date, went back
//!     nothing newer, or a download or check that failed ─► up to date, staying on it, saying why
//!   cut short: downloading ─► up to date · checked stays checked · starting ─► started again
//!   every start of `serve run`: the `one` the record pairs with the build is put in place and started first
//!   said at the edge: the build started says it's running at the network's edge, by its key. Nothing else is asked,
//!     so no other server, or an app it runs, has a say: every server can take a build at once
//! ```
//!
//! What it does is reported for Telemetry as it happens (`Reports`), kept on the device until a server is told, so a
//! server that won't start is reported by its machine all the same: each start, with how long it took and why the
//! run before ended (`one.server.start`, an error where it didn't start); each stop, an error where it wasn't asked
//! (`one.server.stop`); ending unasked `LOOP_ENDS` times within `LOOP` (`one.server.crash_loop`); and each update,
//! how it was taken, how long it took, and whether it was kept, went back or stayed, and why (`one.server.update`).
//!
//! A server that missed a release, as one asleep or away during it, is caught up by its network's update once it's
//! back, which it hears of as the server says it's running, or can reach the network again, at the network's edge.
//!
//! Every start is the one way: a build is started and has `START` to say it's running at the network's edge. What
//! each machine is at is one small record, `state.json` in the client's home's `server/`, which every program changes
//! in one step under one lock (`Here::change`), beside `builds/<build>`, each build kept, `runtimes/<build>`, each
//! runtime kept, `programs/<program>/<build>`, each `one` a pair names, kept by which it is (`one` or `one-cli`), so one
//! of the other put in place by a person, as installing the app over `one-cli` does, runs the server from then on
//! rather than being put back, and `home`,
//! the server's own folder, its key among it. A build is put together from its runtime, as hard links, and its code
//! (`Here::assemble`), so it's a whole Erlang release that any start starts. The server is told on its input what
//! changes of it (`OneCore.Release`), and says it to the network, where it's ready once it's active and running. What
//! the two say to each other is `client::serve`'s.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs};

use anyhow::{Context, Result, bail, ensure};
use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::timeout;

use client::serve::{Said, ServerDaemonStatus, ServerMembership, ServerUpdateStatus, Switch, Told};
use client::{Client, target};

/// The public half of the key the platform signs each build it publishes with, BUILD_SIGNING_KEY in `tooling/release`
/// (`BUILD_SIGNING_KEY` in `.env.schema`).
const KEY: &str = "3fd5f3516020dafc3690044ac56dceef578b1f162b72ec4687af2d764192d2f2";
/// Where the core's latest builds are, for a new network's first server, which has no network to download from yet:
/// a list for each kind of machine, `<target>.json`, as the network's `download` gives it, which `tooling/release`
/// keeps as the network's latest.
const RELEASES: &str = "https://github.com/ptc-au/the-one-app/releases/download/builds";
/// How long every start of a build has to say it's running at the network's edge, as a startup probe's deadline: twice
/// the longest a server's apps took to start in three days (29 s, p99 20 s, 3 Dec), so one that won't start is gone back
/// from within a minute, where a build that stayed starting left its server unready for 3 min (2 Dec, 0.42.38). A
/// start waiting for the network's edge has it from when it last said so (`Said::Waiting`).
const START: Duration = Duration::from_secs(60);
/// How long a server is given to stop: longer than it takes to answer what it took (`OneCore.Application`).
const STOP: Duration = Duration::from_secs(20);
/// How many of the last lines a build said are kept to say why it didn't start.
const LAST: usize = 5;
/// A server that ends without being asked `LOOP_ENDS` times within `LOOP` is in a crash loop.
const LOOP_ENDS: usize = 3;
/// How long a ping that tells a server what's reported may take, before it's kept for next time.
const TELLING: Duration = Duration::from_secs(5);

impl Record {
    /// What's told the server of itself, as its daemon is `daemon`: on its input, and as any build of it is started.
    fn told(&self, daemon: ServerDaemonStatus) -> Told {
        Told::Status(self.status(daemon, name()))
    }
}

/// What this program reports of its server for Telemetry (`Client::report`), each record saying which server.
struct Reports {
    client: Arc<Client>,
    server: String,
}

impl Reports {
    fn report(&self, mut record: Value) {
        record["attributes"]["one.server"] = json!(self.server);
        self.client.report(record);
    }

    /// The server ended without being asked to, `ends` times within `LOOP`: a stop that failed, and a crash loop once
    /// it's `LOOP_ENDS`.
    fn ended_unasked(&self, record: Value, ends: usize, why: &str) {
        self.report(record);
        if ends >= LOOP_ENDS {
            let minutes = LOOP.as_secs() / 60;
            self.report(json!({"name": "one.server.crash_loop", "error": format!("It ended {ends} times in {minutes} minutes without being asked. The last: {why}")}));
        }
    }

    /// An update, as it ended: from which build to which, how long it took, and `went_back` or `stayed` with why where
    /// it wasn't kept.
    fn update(&self, from: &str, to: &str, took: Option<Duration>, error: Option<String>, outcome: &str) {
        let mut record = json!({"name": "one.server.update", "attributes": {
            "one.update.from": from, "one.update.to": to, "one.update.outcome": outcome,
        }});
        if let Some(took) = took {
            record["took"] = json!(took.as_secs_f64() * 1000.0);
        }
        if let Some(error) = error {
            record["error"] = json!(error);
        }
        self.report(record);
    }

    /// A start of the server on `build`, begun at `spawned`, saying why the run before ended, `ended`: what this program
    /// saw, or nothing where it saw nothing, as when it was killed or its machine lost power.
    fn started(&self, build: &str, ended: Option<String>, spawned: Instant) {
        let why = ended.unwrap_or_else(|| "It ended without saying why: killed, or its machine lost power".to_owned());
        self.report(json!({"name": "one.server.start", "took": spawned.elapsed().as_secs_f64() * 1000.0,
            "attributes": {"one.server.build": build, "one.server.restart.reason": why}}));
    }

    /// Tells a server what's reported meanwhile, as asking any server anything has the client tell it what's kept,
    /// holding up nothing: a round trip to a server, which held up telling systemd the server is ready by 450 ms
    /// (2 Dec).
    fn tell_meanwhile(&self) {
        let client = self.client.clone();
        tokio::spawn(async move { timeout(TELLING, client.request("ping", json!({}))).await });
    }
}

/// Now, in milliseconds since 1970.
fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

/// How long since `at`, in milliseconds since 1970.
fn since(at: u64) -> Duration {
    Duration::from_millis(now().saturating_sub(at))
}

/// A line the server said, and the message it is, if it's one: only a line on its output is.
struct Heard {
    line: String,
    said: Option<Said>,
}

/// This device's server, in the client's home.
struct Here {
    folder: PathBuf,
}

mod builds;
mod daemon;
mod here;
mod membership;
#[cfg(unix)]
mod prefetch;
mod record;
#[cfg(target_os = "linux")]
mod relay;
mod runs;
mod switch;
mod update;

pub use builds::*;
pub use daemon::*;
pub use membership::*;
use record::*;
use runs::Runs;
pub use update::*;

/// What's the server's own of how the system keeps it running (`client::system`): on Linux, where systemd waits for it to
/// say it's running (`Type=notify`) and keeps what it says in its journal.
#[cfg(target_os = "linux")]
mod system {
    use super::*;

    /// Has systemd start it now, or again where it's running, with what it's run with now. That returns once the
    /// server answers by its key (`ready`), or failed to start.
    pub async fn start(server: &client::system::Program) -> Result<()> {
        client::system::restart(server)
    }

    /// Where to read what the server says: its unit's journal.
    pub fn log(key: &str) -> String {
        if !client::system::supervised() {
            return "the machine's own log".to_owned();
        }
        format!("`journalctl --user -u {}`", client::system::name(SERVER, key))
    }

    /// Returns once the system clock is synchronised, as the kernel says once a time service (chrony,
    /// systemd-timesyncd) has set it: what `systemd-time-wait-sync` waits for before `time-sync.target`, which a
    /// user's unit can't be ordered after. A machine starting with its hardware clock wrong (a PC that dual-boots
    /// Windows keeps local time in it) runs hours off until then, and a server would stamp its telemetry, its leases
    /// and its tokens' expiry with that (linux, 2 Dec: ten hours ahead for 19 s, 213 spans in the future). The kernel
    /// tells nobody when it's synchronised without stepping the clock, so it's asked each second. Until then the unit
    /// says why it's starting (`systemctl --user status`), and systemd starts it again if it's still waiting by
    /// `TimeoutStartSec`. Only where systemd booted the machine: in a container, as the network's Cloudflare fallback
    /// is (`core/edge/fallback`), the clock is its host's, and nothing in it ever says it's synchronised, so the
    /// fallback waited until it was stopped, every time (3 Dec).
    pub async fn synchronised() {
        // `adjtimex` with no modes only reads, as anyone may: TIME_ERROR while the clock isn't synchronised.
        let waiting = || unsafe { libc::adjtimex(&mut std::mem::zeroed()) } == libc::TIME_ERROR;
        if !client::system::supervised() || !waiting() {
            return;
        }
        eprintln!("Waiting for the system clock to be synchronised (`timedatectl`) before the server starts.");
        notify("STATUS=Waiting for the system clock to be synchronised").ok();
        while waiting() {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }
        notify("STATUS=").ok();
    }

    /// Tells systemd the server is running, as `Type=notify` has it wait for.
    pub fn ready() -> Result<()> {
        notify("READY=1")
    }

    /// Tells systemd a start that said it's waiting (`Said::Waiting`) has `within` from now, as the program gives it
    /// (`Server::started`), where its unit's `TimeoutStartSec` would stop it part-way: moving a network's data to the
    /// runtime takes minutes.
    pub fn waiting(within: Duration) {
        notify(&format!("EXTEND_TIMEOUT_USEC={}", within.as_micros())).ok();
    }

    /// Tells systemd something (`sd_notify`), where it runs this as a unit that's told.
    fn notify(message: &str) -> Result<()> {
        use std::os::linux::net::SocketAddrExt;
        use std::os::unix::net::{SocketAddr, UnixDatagram};
        let Some(socket) = env::var_os("NOTIFY_SOCKET") else { return Ok(()) };
        let socket = socket.to_string_lossy();
        let address = match socket.strip_prefix('@') {
            Some(name) => SocketAddr::from_abstract_name(name)?,
            None => SocketAddr::from_pathname(&*socket)?,
        };
        UnixDatagram::unbound()?.send_to_addr(message.as_bytes(), &address)?;
        Ok(())
    }
}

/// A network's servers run on Linux: a Mac, a Windows PC or a phone runs the One App, which its servers reach.
#[cfg(not(target_os = "linux"))]
#[rustfmt::skip]
mod system {
    use super::*;

    const NONE: &str = "A network's servers run on Linux: this device runs the One App, which its servers reach.";
    pub async fn start(_: &client::system::Program) -> Result<()> { bail!(NONE) }
    pub fn ready() -> Result<()> { bail!(NONE) }
    pub fn waiting(_: Duration) {}
    pub async fn synchronised() {}
    pub fn log(_: &str) -> String { NONE.to_owned() }
}
