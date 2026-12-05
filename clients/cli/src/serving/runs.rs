//! Which server a build runs, One Core's or the runtime's, and whether a server may start it beside the network's
//! others (`proceeds`), with no I/O: `switch` asks the network, and `checks/switch.rs` checks it in every order
//! servers starting on either side of a switch could give it.

/// Which server a build runs.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub enum Runs {
    Elixir,
    Runtime,
}

impl Runs {
    /// What `said` says it runs: One Core's only where it says so, as a network the runtime set up says nothing.
    pub fn of(said: &serde_json::Value) -> Runs {
        if said["runs"] == "elixir" { Runs::Elixir } else { Runs::Runtime }
    }

    pub fn name(self) -> &'static str {
        match self {
            Runs::Elixir => "elixir",
            Runs::Runtime => "runtime",
        }
    }
}

/// Another of the network's servers, as this one sees it before it starts: which it said it's starting, and whether
/// it may be serving or about to (`here`): ready, starting or stopping at the edge, connected within `LEFT`, or said
/// it's starting within `SEEN_WITHIN`.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub struct Other {
    pub runs: Runs,
    pub here: bool,
}

/// Whether a server may start `mine`, with no I/O: the network says to run it, as read after this server said it's
/// starting it, and every other server that may be here runs it too.
pub fn proceeds(mine: Runs, network: Runs, others: &[Other]) -> bool {
    mine == network && others.iter().all(|other| other.runs == mine || !other.here)
}
