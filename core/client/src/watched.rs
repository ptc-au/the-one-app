// @pure
//! What a client's views read, which it says to each server it watches, so a server tells it of a change only to what
//! it reads, as MCP's `resources/subscribe` has a client name what it wants `notifications/resources/updated` of: the
//! tools whose answers its views were given, by name. A server tells a watcher what changed for its own person, or for
//! everyone, and only of what it reads (`tells`); one that said nothing of what it reads, as a client from before
//! protocol 10, is told everything.
//!
//! A server tells of a change only once it knows a client reads it, so a view that reads something new and is
//! answered before every server knows misses a change made meanwhile on a server that didn't yet: once every server
//! has answered what it was told (`answered`), what's newly read is read again, as a client subscribes and then reads,
//! so nothing changed before that is missed. Checked in every interleaving by `checks/watch.rs`.
use std::collections::BTreeSet;

/// What a client has said it reads, to every server it watches, and what it's saying now.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Watched {
    /// What every server answered being told, or couldn't be reached to be: what's read again once it's said.
    pub said: BTreeSet<String>,
    /// What it's saying now, and which time it's said it.
    pub saying: Option<(u64, BTreeSet<String>)>,
    /// How many times it's said what it reads.
    pub rounds: u64,
}

impl Watched {
    /// What it reads, as it tells a server: what it's saying now, or else what it said.
    pub fn reads(&self) -> &BTreeSet<String> {
        self.saying.as_ref().map_or(&self.said, |(_, reads)| reads)
    }

    /// Its views now read `reads`: what to say to every server, and which time it's said, unless it's what it says.
    pub fn reading(&mut self, reads: BTreeSet<String>) -> Option<(u64, BTreeSet<String>)> {
        if *self.reads() == reads {
            return None;
        }
        self.rounds += 1;
        self.saying = Some((self.rounds, reads.clone()));
        Some((self.rounds, reads))
    }

    /// Every server answered, or couldn't be reached, as it said what it reads the `round`th time: what was newly read
    /// is asked again. One said again since is what's waited for.
    pub fn answered(&mut self, round: u64) -> BTreeSet<String> {
        match self.saying.take() {
            Some((said, reads)) if said == round => {
                let newly = reads.difference(&self.said).cloned().collect();
                self.said = reads;
                newly
            }
            saying => {
                self.saying = saying;
                BTreeSet::new()
            }
        }
    }
}

/// Whether a server tells a watcher of a change. The watcher is `user`'s, where it proved one, and reads `reads`, where
/// it said (`Watched`). The change is to `whose` data, a user's, or with none, a group's or the network's, which any of
/// its members may read; to `app`'s tools, or only `tools`, or with neither, anything, as an install does.
pub fn tells(user: Option<&str>, reads: Option<&BTreeSet<String>>, whose: Option<&str>, app: Option<&str>, tools: Option<&[String]>) -> bool {
    if let (Some(user), Some(whose)) = (user, whose)
        && user != whose
    {
        return false;
    }
    let Some(reads) = reads else { return true };
    match (tools, app) {
        (Some(tools), _) => tools.iter().any(|tool| reads.contains(tool)),
        (None, Some(app)) => reads.iter().any(|tool| tool.strip_prefix(app).is_some_and(|rest| rest.starts_with('_'))),
        (None, None) => true,
    }
}
