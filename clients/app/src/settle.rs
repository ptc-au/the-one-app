// @pure
//! When the app asks again for what servers said changed, as a plain step function: it's handed that a server said
//! anything changed, or that the time it asked to be woken at has come, and the time; whether to ask now comes out. The
//! notice loop (`session`) does what it says, and `checks/settle.rs` runs it in every interleaving of messages and times.
//!
//! A server starting on a new build says anything changed of each app it loads, each saying a little more, which asking
//! again for each listed the network's apps and had every view ask again as fast as the servers answered (PTC, 30 Nov:
//! 83 listings a second for 10 s, in a page). The first is asked about at once, and what comes while that's answered, or
//! until things have been quiet for `SETTLE`, once when they have been, as debouncing a search box does. `host.js`'s
//! `anything` is the same rule.
use std::time::Duration;

/// How long servers have to say nothing before what they said after the last time it asked is asked about.
pub const SETTLE: Duration = Duration::from_secs(1);

/// What's been heard and not asked about, and when things are quiet enough to ask. Times are from when the loop began.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Settle {
    /// When it's been quiet long enough: `SETTLE` after the last thing said, or after it last asked.
    quiet_at: Option<Duration>,
    /// Something was said after it last asked.
    pending: bool,
}

impl Settle {
    /// A server said anything changed at `now`. Whether to ask now: it's the first in a while. Otherwise it's
    /// asked about when it's been quiet (`elapsed`).
    pub fn heard(&mut self, now: Duration) -> bool {
        let busy = self.quiet_at.is_some_and(|at| now < at);
        self.quiet_at = Some(now + SETTLE);
        self.pending = busy;
        !busy
    }

    /// `now` is at or after what `wake` said. Whether to ask now: something was said since it last asked.
    pub fn elapsed(&mut self, now: Duration) -> bool {
        if self.quiet_at.is_none_or(|at| now < at) {
            return false;
        }
        self.quiet_at = None;
        std::mem::take(&mut self.pending)
    }

    /// When to call `elapsed`, if anything says it's needed.
    pub fn wake(&self) -> Option<Duration> {
        self.quiet_at.filter(|_| self.pending)
    }
}
