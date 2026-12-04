//! What `one serve run` (`clients/cli/src/serving.rs`) and the server it keeps running (`OneCore.Release`) say to
//! each other: a line of JSON each, one of the messages here, which both read and write by this one definition, the
//! server's Elixir through its NIF (`core/server/nif/one_core_iroh`).
//!
//! The program tells the server what it is (`Told`), as it starts it, in `ONE_SERVER_STATUS`, and on its input as that
//! changes, and asks it for the latest builds. The server says on its output that it's running, that it's asked to
//! update, that it can reach the network again and the latest builds, and a build being checked says which it is
//! (`Said`). Taking a build asks nothing of any other server:
//! what to take is read by this one, and whether it answers is asked of it by its key.

use serde::{Deserialize, Serialize};

/// Whether the device is one of its network's servers: joining while `one serve on` makes it one, until it answers
/// by its key, active, and leaving while `one serve off` drains it.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Default, Debug)]
#[serde(rename_all = "snake_case")]
pub enum ServerMembership {
    #[default]
    Inactive,
    Joining,
    Active,
    Leaving,
}

/// The program the system keeps running: starting until the server answers by its key, running, and stopping.
/// Stopped is what the network's edge says of one that's gone.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum ServerDaemonStatus {
    Starting,
    Running,
    Stopping,
}

/// Where an update is: up to date, downloading the latest server build and `one` together while the server answers
/// on, and checking the build starts (preparing), checked and waiting to be told to go, and verifying them.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Default, Debug)]
#[serde(rename_all = "snake_case")]
pub enum ServerUpdateStatus {
    #[default]
    UpToDate,
    Downloading,
    Checked,
    Verifying,
}

/// Where downloading is once it's downloaded, checking the build starts, and where verifying is, starting it in the
/// server's place.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum ServerUpdateStage {
    Checking,
    Starting,
}

/// What a server is, all of it, each time the program says it.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Status {
    pub server_membership: ServerMembership,
    pub server_daemon_status: ServerDaemonStatus,
    pub server_update_status: ServerUpdateStatus,
    /// Where verifying is, while it's verifying.
    pub server_update_stage: Option<ServerUpdateStage>,
    /// The build being prepared, checked or verified.
    pub next_build: Option<String>,
    /// The builds' name of the `one` that runs it, which it takes the latest of: `one-cli/linux-x86_64`.
    pub program_name: Option<String>,
    /// The build of the `one` running it, and of the one being prepared, checked or verified with `next_build`.
    pub program: Option<String>,
    pub next_program: Option<String>,
    /// Why the last update didn't take, which the server says until one does.
    pub went_back: Option<String>,
}

/// What the program tells the server.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(untagged)]
pub enum Told {
    /// Say the latest builds for this kind of machine (`Said::Latest`, `Said::NoLatest`).
    Latest { latest: String },
    /// The first line on its input where it's started with `ONE_PREFETCH`: the asks of the presigner its last start
    /// made, which the program is asking again as it starts it (`OneCore.Bucket.Prefetch`), each told once next.
    Prefetching { prefetching: Vec<String> },
    /// What the presigner answered one of them, told as it answers.
    Prefetched { prefetched: Prefetched },
    /// What it is now.
    Status(Status),
    /// Take over from the build it was started beside on standby, which has stopped (`Said::Standby`): always `true`.
    TakeOver { take_over: bool },
    /// The runs of clients connected to the network's relay, which the program runs for it (`Said::Relay`), each as
    /// the device it's for, its own key, and whether it answers the device's own tools, where it says: told as they
    /// change, and as a build of it starts.
    RelayDevices { relay_devices: Vec<(String, String, Option<bool>)> },
    /// The relay's tunnel has registered its first connection to Cloudflare, so the relay is reached at the network's
    /// address from now (`Said::Relay`): always `true`. The server's endpoint, which tried the relay before that and
    /// waits to try again, connects to it now.
    RelayRegistered { relay_registered: bool },
    /// Take a build in place of the one it runs, as one whose code is the same, told only to a server that said it
    /// takes one so (`Said::Running`'s `switches`): it says it's on it once the network's edge has it
    /// (`Said::Reported`).
    Switch { switch: Switch },
}

/// What the program needs to run the network's relay for its server (`Said::Relay`): the token the server shows its
/// network's edge as it asks whom the relay admits, and the `cloudflared` the relay's tunnel connector runs. The
/// relay tunnel's own token is the server's environment's (`RELAY_TOKEN`), which the program reads where the server
/// does, never said.
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Hash, Debug)]
pub struct RelayRun {
    pub token: String,
    pub cloudflared: String,
}

/// A build a server takes in place (`Told::Switch`): its name, and the folder it's put together in.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Switch {
    pub build: String,
    pub root: String,
}

/// What the server, or a build being checked, says.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Said {
    /// It has started, and answers by this key. `switches` where it takes a build whose code is its own in place
    /// (`Told::Switch`), as a server from before it doesn't, and one whose NIF doesn't know it can't say.
    Running {
        key: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        switches: bool,
    },
    /// Started on standby (`ONE_SERVER_STANDBY`) beside the build it takes over from, it has loaded what it runs, and
    /// waits to be told to take over (`Told::TakeOver`) once that one has stopped.
    Standby,
    /// It's waiting to start, for `why` (the network's edge, which it can't reach yet), so a start isn't over while it
    /// does: the program keeping it running gives it its time to start again.
    Waiting { why: String },
    /// Its network's updater told it to prepare the latest builds: download and check them, and say how it takes them.
    Prepare,
    /// Its network's updater told it to take the builds it has checked.
    Go,
    /// The network's edge took what it said it is, as this build.
    Reported { build: String },
    /// Whether it's the network's active server now, said as the edge says that moved (`OneCore.Servers.active?/0`): a
    /// server that isn't has nothing to lose by the program keeping it running starting again on a newer `one`.
    /// Said by a build that knows it, so one that says nothing is taken to be.
    Active(bool),
    /// The latest builds for the kind of machine it was asked, by what they are (`server-code`, `one`), each with a
    /// link to download it by, as it read them from the network's bucket.
    Latest { builds: serde_json::Map<String, serde_json::Value> },
    /// It couldn't read the latest builds.
    NoLatest { why: String },
    /// The build being checked started, loaded its NIFs, and is this one (`OneCore.Release.check/0`).
    Checked { build: String },
    /// Run the network's relay for it, as the edge names this server to, or stop it, `None`: said only by a build
    /// started with `ONE_RELAYS`, which the program running the relay starts it with. The relay goes on as one build
    /// takes over from another, so no device connected to it is dropped.
    Relay(Option<RelayRun>),
}

impl Said {
    /// The message a line the server said is, or `None` for anything else it says, as what it logs.
    pub fn read(line: &str) -> Option<Self> {
        serde_json::from_str(line).ok()
    }
}

impl std::fmt::Display for Said {
    /// The line it's said in.
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&serde_json::to_string(self).map_err(|_| std::fmt::Error)?)
    }
}

impl std::fmt::Display for Told {
    /// The line it's told in.
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str(&serde_json::to_string(self).map_err(|_| std::fmt::Error)?)
    }
}

/// What the presigner answered an ask the program made for the server as it started it (`Told::Prefetched`): the
/// ask, a read or a list as the server sends it to `/presigner/read`, and the response, where it's what the bucket
/// said of the blob (200 or 404), or none where it's anything else, which the server then asks itself.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Prefetched {
    pub ask: String,
    pub response: Option<PrefetchedResponse>,
}

/// A response, with its body in base64, as a line of JSON holds only text.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct PrefetchedResponse {
    pub status: u16,
    pub headers: std::collections::BTreeMap<String, String>,
    pub body: String,
}
