// @pure
//! Which of the network's apps a server build takes to the core's commit it was built from, as One Core's
//! `OneCore.Apps.Lifecycle.update_core_apps/0` decided, with no I/O: `Server::update_core_apps` reads the listing and
//! asks git, and `checks/core_apps.rs` gives this every interleaving of servers, builds and deploys.

/// The network's app of a name, as its listing says it, against the core's repo.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Listed<C> {
    /// None is deployed.
    Absent,
    /// It was deployed with no commit: its files were sent.
    NoCommit,
    /// It was deployed from another repo, which the core's apps leave alone.
    Other,
    /// It was deployed from the core's repo at this commit.
    Core(C),
}

/// Whether the app listed as `listed` is behind the core at `commit`: one that isn't deployed, or was deployed with no
/// commit, or from a commit of the core's that isn't `commit`, isn't newer than it and whose folder changed since.
/// `ancestry` says of a listed commit whether it descends from `commit`, and whether the app's folder is the same at
/// both, and is asked only where it decides it. One deployed from a newer commit is never taken back.
pub fn behind<C: PartialEq>(listed: &Listed<C>, commit: &C, ancestry: impl FnOnce(&C) -> (bool, bool)) -> bool {
    match listed {
        Listed::Absent | Listed::NoCommit => true,
        Listed::Other => false,
        Listed::Core(was) if was == commit => false,
        Listed::Core(was) => {
            let (newer, same_folder) = ancestry(was);
            !newer && !same_folder
        }
    }
}
