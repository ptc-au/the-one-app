// @pure
//! What this device is as a server, its record (`state.json`), and how `one serve run` changes it as each part of an
//! update happens: step functions, each handed what happened and the time, which change the record and give what the
//! program then does. The program does it (`daemon.rs`, `update.rs`), each change made under the record's lock
//! (`Here::change`), so what another program changed meanwhile is kept. `core/edge/checks/update.ts` runs these, built
//! for WebAssembly (`checks/record-wasm`), as each server in the network's update, in every interleaving.

use std::time::Duration;

use client::serve::{ServerDaemonStatus, ServerMembership, ServerUpdateStage, ServerUpdateStatus, Status};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Which build of `one` an update takes the latest of: the app, with its window, or `one` built without it.
pub const PROGRAM: &str = if cfg!(feature = "window") { "one" } else { "one-cli" };
/// A server that ends without being asked `LOOP_ENDS` times within `LOOP` is in a crash loop.
pub const LOOP: Duration = Duration::from_secs(600);

/// Where joining or leaving is: each has the one way out on failure, back to where it began.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum ServerMembershipStage {
    Registering,
    Downloading,
    Installing,
    Starting,
    Draining,
    Deregistering,
    Uninstalling,
}

/// A server's build and the `one` that runs it, which an update takes, keeps and goes back from together.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Pair {
    pub build: String,
    pub program: String,
}

/// What this device is as a server, written in one step (`Here::change`).
#[derive(Serialize, Deserialize, Default, Debug)]
pub struct Record {
    pub server_membership: ServerMembership,
    pub server_membership_stage: Option<ServerMembershipStage>,
    pub server_update_status: ServerUpdateStatus,
    pub server_update_stage: Option<ServerUpdateStage>,
    pub current: Option<Pair>,
    pub previous: Option<Pair>,
    pub next: Option<Pair>,
    /// Why the last update didn't take, which the server says until one does.
    pub went_back: Option<String>,
    /// Why the server's last run ended, as this program saw it, which its next start reports.
    pub ended: Option<String>,
    /// When it ended without being asked within the last `LOOP`, in milliseconds since 1970.
    #[serde(default)]
    pub unasked: Vec<u64>,
    /// When the update being taken by restarting was told to go, in milliseconds since 1970.
    pub update_began: Option<u64>,
    /// Whom the server is for (`ONE_SUBJECT`), as it was joined and says as it starts, so `one serve on` registers it
    /// for them again whoever runs it.
    #[serde(default)]
    pub subject: Option<String>,
}

/// What a start that said it's running ends: why the run before ended, as this program saw it, when the update it
/// took was told to go, and the build it took it from.
#[derive(Default)]
pub struct Started {
    pub ended: Option<String>,
    pub began: Option<u64>,
    pub from: Option<String>,
}

impl Record {
    /// What it is, all of it, as the server's program is `daemon` and the `one` running it is `program_name`: what
    /// the server is told, and says to the network.
    pub fn status(&self, daemon: ServerDaemonStatus, program_name: String) -> Status {
        Status {
            server_membership: self.server_membership,
            server_daemon_status: daemon,
            server_update_status: self.server_update_status,
            server_update_stage: self.server_update_stage,
            next_build: self.next.as_ref().map(|next| next.build.clone()),
            program_name: Some(program_name),
            program: self.pair().map(|pair| pair.program),
            next_program: self.next.as_ref().map(|next| next.program.clone()),
            went_back: self.went_back.clone(),
        }
    }

    /// The pair a start of the server runs: the one being verified, or the one it's on.
    pub fn pair(&self) -> Option<Pair> {
        if self.server_update_status == ServerUpdateStatus::Verifying { self.next.clone() } else { self.current.clone() }
    }

    /// `one serve run` begins, for `subject`, before it starts the server. A download cut short, as this program or
    /// the server stopped, is one that failed: it's up to date again on what it was on. A pair checked stays checked,
    /// and one being verified is started again.
    pub fn begun(&mut self, subject: String) {
        self.subject = Some(subject);
        if self.server_update_status == ServerUpdateStatus::Downloading {
            self.server_update_status = ServerUpdateStatus::UpToDate;
            self.server_update_stage = None;
            self.next = None;
        }
    }

    /// The server on `pair` said it's running at the network's edge, as the build `verifying` says it's verifying or
    /// not: that pair is kept, and a server joining is active.
    pub fn started(&mut self, pair: &Pair, verifying: bool) -> Started {
        let from = self.current.as_ref().map(|current| current.build.clone());
        let started = Started { ended: self.ended.take(), began: self.update_began.take(), from };
        if verifying {
            self.previous = self.current.replace(pair.clone());
            self.next = None;
            self.went_back = None;
            self.server_update_status = ServerUpdateStatus::UpToDate;
            self.server_update_stage = None;
        }
        if self.server_membership == ServerMembership::Joining {
            self.server_membership = ServerMembership::Active;
            self.server_membership_stage = None;
        }
        started
    }

    /// The server didn't start, `failed`, as at `now`, for `why`: a pair being verified (`verifying`) is gone back
    /// from, to the one it's on, saying so until an update takes, and the `one` paired with that one is put in place as
    /// it's started. Gives how many times it ended unasked within `LOOP`, and when the update was told to go.
    pub fn didnt_start(&mut self, failed: &str, why: &str, verifying: bool, now: u64) -> (usize, Option<u64>) {
        let ends = self.ended_unasked(failed, now);
        let began = self.update_began.take();
        if verifying {
            let build = |pair: &Option<Pair>| pair.as_ref().map(|pair| pair.build.clone()).unwrap_or_default();
            self.went_back = Some(format!("Went back to {} from {}: {why}", build(&self.current), build(&self.next)));
            self.next = None;
            self.server_update_status = ServerUpdateStatus::UpToDate;
            self.server_update_stage = None;
        }
        (ends, began)
    }

    /// The server ended without being asked to, at `now`, for `why`, which its next start reports. Gives how many
    /// times it has within `LOOP`.
    pub fn ended_unasked(&mut self, why: &str, now: u64) -> usize {
        self.unasked.retain(|at| now.saturating_sub(*at) < LOOP.as_millis() as u64);
        self.unasked.push(now);
        self.ended = Some(why.to_owned());
        self.unasked.len()
    }

    /// The server said its network's update told it to prepare: it's downloading the latest pair, not yet known.
    pub fn prepare(&mut self) {
        self.server_update_status = ServerUpdateStatus::Downloading;
        self.server_update_stage = None;
        self.next = None;
    }

    /// The server said the network's latest `builds`, as it prepares: it's checking the pair they make for it, which
    /// it gives to take, or, where that's the pair it's on, it's up to date on it.
    pub fn latest(&mut self, builds: &Map<String, Value>) -> Option<Pair> {
        let next = self.current.as_ref().and_then(|current| latest_pair(builds, current));
        if next.is_some() {
            self.next = next.clone();
            self.server_update_stage = Some(ServerUpdateStage::Checking);
        } else {
            self.server_update_status = ServerUpdateStatus::UpToDate;
            self.went_back = None;
        }
        next
    }

    /// The pair it's preparing is downloaded and checked: it's waiting to be told to go.
    pub fn checked(&mut self) {
        self.server_update_status = ServerUpdateStatus::Checked;
        self.server_update_stage = None;
    }

    /// Preparing failed, or the pair it was told to go to didn't start beside the one running, for `why`: it's up to
    /// date on what it's on, which runs on, saying why it stayed until an update takes. Gives the pair it didn't take.
    pub fn stayed(&mut self, why: &str) -> Option<Pair> {
        let on = self.current.as_ref().map(|current| current.build.as_str()).unwrap_or_default();
        self.went_back = Some(format!("Stayed on {on}: {why}"));
        self.server_update_status = ServerUpdateStatus::UpToDate;
        self.server_update_stage = None;
        self.update_began = None;
        self.ended = None;
        self.next.take()
    }

    /// The server said its network's update told it to go, at `now`: where it has a pair checked, it's verifying it,
    /// and gives it, for the program to stop the server and start that pair in its place. Otherwise it does nothing.
    pub fn go(&mut self, now: u64) -> Option<Pair> {
        let next = self.next.clone().filter(|_| self.server_update_status == ServerUpdateStatus::Checked)?;
        self.server_update_status = ServerUpdateStatus::Verifying;
        self.server_update_stage = Some(ServerUpdateStage::Starting);
        self.update_began = Some(now);
        self.ended = Some(format!("It restarted to take {}", next.build));
        Some(next)
    }
}

/// The pair the network's latest `builds` make for a server on `current`, where it's another.
pub fn latest_pair(builds: &Map<String, Value>, current: &Pair) -> Option<Pair> {
    let next = Pair {
        build: latest(builds).unwrap_or(&current.build).to_owned(),
        program: builds.get(PROGRAM).and_then(|one| one["build"].as_str()).unwrap_or(&current.program).to_owned(),
    };
    (&next != current).then_some(next)
}

/// The latest server build among the network's `builds`: its code's, where there's a runtime for this kind of machine
/// to go with it.
pub fn latest(builds: &Map<String, Value>) -> Option<&str> {
    builds.get("server-runtime").and(builds.get("server-code")).and_then(|code| code["build"].as_str())
}

/// Where taking over a pair is, started on standby beside the server running (`update::go`): the new build loading what
/// it runs, the one running stopping, the new one taking over, and how it ended. Kept in the program alone: a program
/// that ends meanwhile ends both builds with it, and its next start runs the pair the record names, as any does.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Takeover {
    Standby,
    Stopping,
    TakingOver,
    /// The new build answers by the server's key: its pair is kept.
    Took,
    /// The new build didn't get as far as standby, and the one running runs on: the server stays on its pair.
    Stayed,
    /// The new build didn't take over once the one running had stopped: the pair before is started again.
    WentBack,
}

/// What the program hears of the two builds while it takes over.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Happened {
    /// The new build said it's on standby.
    Standby,
    /// The build that was running has stopped, having answered what it took.
    Stopped,
    /// The new build said it's running at the network's edge.
    Running,
    /// The new build stopped, or didn't say what it was waited for within `START`. One that stops while the build
    /// running stops is heard of once it has, as it's told to take over.
    Failed,
}

/// What the program does next: stop the build running, tell the new one to take over, kill the new one (where it
/// failed), or nothing more.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Do {
    Stop,
    TakeOver,
    Kill,
    Nothing,
}

/// A step of taking over: where it's `at` and what `happened`, to where it is then and what the program does. The one
/// running is stopped only once the new one has loaded what it runs, and the new one takes over only once that one has
/// stopped, so the two never answer by the server's key at once; and a new build that fails before it's on standby
/// leaves the one running as it was.
pub fn takeover(at: Takeover, happened: Happened) -> (Takeover, Do) {
    match (at, happened) {
        (Takeover::Standby, Happened::Standby) => (Takeover::Stopping, Do::Stop),
        (Takeover::Standby, Happened::Failed) => (Takeover::Stayed, Do::Kill),
        (Takeover::Stopping, Happened::Stopped) => (Takeover::TakingOver, Do::TakeOver),
        (Takeover::TakingOver, Happened::Running) => (Takeover::Took, Do::Nothing),
        (Takeover::TakingOver, Happened::Failed) => (Takeover::WentBack, Do::Kill),
        (at, _) => (at, Do::Nothing),
    }
}

/// What moves the network's relay this program runs for its server (`relay::Relays`): a build of the server said to run
/// it or to stop it (`Said::Relay`), or a build is started, which runs the relay through this program or, a build from
/// before `relay::RELAYS`, in its own runtime.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum RelayHeard {
    Said(bool),
    Starting { runs_it_itself: bool },
}

/// Whether this program runs the network's relay, as it did (`runs`), once it heard `heard`. Only a build says to stop
/// it, as the edge names another server to run it: a build that stops, as one does for the next to take over, says
/// nothing, and the relay goes on for whichever takes over, every device staying connected. A build that runs it
/// itself has it stopped here first, as the network has one relay.
pub fn relay(runs: bool, heard: RelayHeard) -> bool {
    match heard {
        RelayHeard::Said(run) => run,
        RelayHeard::Starting { runs_it_itself: true } => false,
        RelayHeard::Starting { runs_it_itself: false } => runs,
    }
}
