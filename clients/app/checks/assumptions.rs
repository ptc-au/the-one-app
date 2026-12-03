//! What the app's loop for what servers say changed relies on from outside it, each with the doc that states it. The
//! world in `settle.rs` keeps to these and nothing more; anything not here is the environment's nondeterministic
//! choice, and the code has to be right without it.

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
        id: "monotonic",
        says: "An Instant never goes back: a later one is never earlier than one before it.",
        doc: "https://doc.rust-lang.org/std/time/struct.Instant.html#monotonicity",
        rules_out: "a time lower than one the loop was already handed",
    },
    Assumption {
        id: "sleep-until",
        says: "A sleep until a deadline completes no earlier than it, and may be late, as the runtime has other work to do.",
        doc: "https://docs.rs/tokio/latest/tokio/time/fn.sleep_until.html",
        rules_out: "waking before the time it asked for; waking late is free, after any number of messages",
    },
    Assumption {
        id: "broadcast",
        says: "A message sent to a broadcast channel is received once by each receiver that was there, unless the channel was full, which a receiver is told of (Lagged).",
        doc: "https://docs.rs/tokio/latest/tokio/sync/broadcast/index.html",
        rules_out: "a message lost with no Lagged; a message heard twice",
    },
    Assumption {
        id: "mac-local-network",
        says: "A Mac asks its user once for each program, to send to a local network's address; command-line tools run from Terminal or over SSH, and their child processes, are allowed. Any other process is tied to its responsible code (the app that started it, or a launchd agent's AssociatedBundleIdentifiers), or has an Info.plist embedded in its binary. It knows a program by its main executable's UUID, which must be unique to it: with none, or one shared with other programs, it may behave unpredictably.",
        doc: "https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy",
        rules_out: "a Mac's local network privacy needing more than the one permission given to the app; a shim's copy of the program (`shortcuts.rs`) with the app's UUID",
    },
];
