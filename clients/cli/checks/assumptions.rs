//! What `one serve` relies on from the system it runs on as it keeps a server running and takes its builds
//! (`src/serving*`), each with the doc that states it. Anything not here is the environment's nondeterministic choice,
//! and the code has to be right without it.

pub struct Assumption {
    pub id: &'static str,
    /// What the doc says, in our words.
    pub says: &'static str,
    pub doc: &'static str,
    /// What the environment may then not do.
    pub rules_out: &'static str,
}

pub const ASSUMPTIONS: &[Assumption] = &[
    Assumption {
        id: "rename-atomic",
        says: "rename() replaces the file it's renamed over in one step: anyone opening that name finds the old file or the new, never neither.",
        doc: "https://pubs.opengroup.org/onlinepubs/9799919799/functions/rename.html",
        rules_out: "a record (`state.json`) that's half the old and half the new",
    },
    Assumption {
        id: "fsync-durable",
        says: "fsync() returns once the file's data is on the disk; the entry naming it in its folder is on it only once the folder is synced too.",
        doc: "https://man7.org/linux/man-pages/man2/fsync.2.html",
        rules_out: "a power cut after `Here::change` losing what it wrote, which `atomic-write-file` syncs, file and folder, before it returns",
    },
    Assumption {
        id: "pipe-order",
        says: "What's written to a pipe is read from it in the order it was written, and once every write end is closed a read sees the end of it.",
        doc: "https://man7.org/linux/man-pages/man7/pipe.7.html",
        rules_out: "a server's `running` line read before what it said earlier, or lost while it runs; a server whose program is gone reading on, so it stops (`OneCore.Release.read/0`)",
    },
    Assumption {
        id: "unit-stops-children",
        says: "A unit that stops, as one does once its main process exits, kills what's left in its control group: with KillMode=mixed (`core/client/src/system.rs`) the main process gets SIGTERM and the rest SIGKILL.",
        doc: "https://www.freedesktop.org/software/systemd/man/latest/systemd.kill.html",
        rules_out: "a Linux server outliving the `one serve run` that started it, whatever holds its input",
    },
    Assumption {
        id: "clock-synchronised",
        says: "adjtimex() gives TIME_ERROR while the system clock isn't synchronised, and a time service (chrony, systemd-timesyncd) clears it once it has set the clock; anyone may read it.",
        doc: "https://man7.org/linux/man-pages/man2/adjtimex.2.html",
        rules_out: "a Linux server starting on a clock that boot read from a hardware clock hours off, before the machine's time service set it (`synchronised`)",
    },
    Assumption {
        id: "exec-keeps-children",
        says: "execve() keeps the process's PID, and with it its children, which go on running under the new program; only file descriptors marked close-on-exec are closed.",
        doc: "https://man7.org/linux/man-pages/man2/execve.2.html",
        rules_out: "nothing: what this program started outlives its running another `one` in its place (`again`), so it stops the relay's connector first (`Launch::again`), as one left would pass the relay's tunnel on to a port whose listener closed with the exec",
    },
    Assumption {
        id: "tunnel-replicas",
        says: "Cloudflare sends each request on a tunnel to one of its connected replicas, the closest, whatever that replica's origin does with it.",
        doc: "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/",
        rules_out: "nothing: a connector left running for a relay that's gone is sent devices' connections as any other is, each answered 502, so only one runs at a time (`Relays`)",
    },
    Assumption {
        id: "network-change-reconnects",
        says: "Endpoint::network_change() tells the endpoint its network may have changed, which has it look for its home relay again at once, where it had waited to try again.",
        doc: "https://docs.rs/iroh/1.4.1/iroh/struct.Endpoint.html#method.network_change",
        rules_out: "nothing: a server told its relay's tunnel registered (`Told::RelayRegistered`) that doesn't connect then connects on iroh's own retry, only later, and a device doesn't wait on it (`Client::first` asks through the edge where no server is ready)",
    },
    Assumption {
        id: "bucket-strong",
        says: "S3 (and R2) give strong read-after-write consistency: a read after a write that succeeded sees it, and a list after it lists it.",
        doc: "https://aws.amazon.com/s3/consistency/",
        rules_out: "a server starting after a switch missing what another said it's starting (`servers/<key>/runs`), or `network/server` as it was before the flip",
    },
    Assumption {
        id: "seen-within",
        says: "No doc: a server that passed its switch check says it's starting at its network's edge within a minute (`SEEN_WITHIN`), as `one serve run` gives a start that long (`START`) and the server reports first as it starts.",
        doc: "",
        rules_out: "a server passing its check and serving unseen after what it said it's starting has gone stale, beside one of the other kind (`checks/switch.rs`)",
    },
];

// Not assumed, so the code is right without it:
// - That a good build starts and says it's running within `START` (60 s), on a machine under any load. A build that
//   doesn't is gone back from, saying why, and the network's update tries it again (`RETRIES` in
//   `core/edge/updater/rules.ts`), as `core/edge/checks/update.ts` checks with updates that fail at any step: the
//   deadline decides only how soon a slow start is given up, never which build a server ends on.
// - That a rename survives a power cut on Windows, where `atomic-write-file` syncs the file but MoveFileEx is given no
//   MOVEFILE_WRITE_THROUGH: the record is then as it was before, whole, and a server on the pair before is behind,
//   which its update takes it from.
