// @pure
//! A window's handover from the page it shows to its app's new version's (`Windows::reload`), as plain functions: the
//! new page starts beside the one shown, which keeps running, both answered at once, until the new one is ready to take
//! its place. `checks/handover.rs` runs them in every interleaving of what's asked, answered and done.
use std::time::Duration;

/// How long a window's new page, or a new window's snapshot over its page, waits for its page to hear back from what it
/// first asked before the page shows as it is, its own loading state.
pub const SHOWN_WITHIN: Duration = Duration::from_millis(1000);

/// Which of a window's pages what's answered to a page reaches.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Whose {
    /// The page it shows, or one in its frames.
    Shown,
    /// Its new version's, starting beside it, or one in its frames.
    Incoming,
    /// Neither: the page that asked is gone, as the one before a new version took its place.
    Gone,
}

/// Which page an answer reaches: the one that asked, wherever it is, whether `shown` or `incoming` is it.
pub fn whose(shown: bool, incoming: bool) -> Whose {
    match (shown, incoming) {
        (true, _) => Whose::Shown,
        (false, true) => Whose::Incoming,
        (false, false) => Whose::Gone,
    }
}

/// Whether a window's new page takes the place of the one it shows: it has heard back from what it first asked
/// (`starting` no more), or has `waited` as long as a new window's snapshot covers its page; and nothing's under way on
/// the one it shows that the swap would lose (`in_use`), a press held or what's typed and not yet taken.
pub fn swaps(starting: bool, waited: Duration, in_use: bool) -> bool {
    (!starting || waited >= SHOWN_WITHIN) && !in_use
}
