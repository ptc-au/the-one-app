// @pure
//! A page's lifecycle, as Chrome's Page Lifecycle API has it (https://developer.chrome.com/docs/web-platform/page-lifecycle-api):
//! active while it's seen and has the keyboard, passive while it's seen without, hidden while it isn't seen, and frozen
//! once it's been hidden for `FREEZE_AFTER`, or at once while its person is away from the device (`idle()`) and hasn't
//! touched the page for `AWAY` either, as an agent driving it doesn't touch the device (the inspector). Frozen, its
//! code doesn't run: none of its timers fire and nothing it's sent reaches it, so it asks nothing. It hears `freeze` as
//! it's frozen and `resume` before anything else as it's resumed, then what it was sent meanwhile, in order, so it
//! catches up as its person comes back. A page in a call, or showing a live video, stays awake, as Chrome keeps a tab
//! with a live WebRTC connection. A menu bar extra's page is seen while its icon is, as it holds what it holds open
//! (a call, a person's presence) with its panel put away (`computer::menu_bar`). `checks/lifecycle.rs` runs these in
//! every interleaving of what happens to a page.

/// How long a page is hidden before it's frozen, as Chrome freezes a tab hidden for five minutes.
pub const FREEZE_AFTER: u64 = 5 * 60_000;

/// How long a page untouched is away, while its device says its person is, as its host counts the device's idle time.
pub const AWAY: u64 = 5 * 60_000;

/// Where a page is in its lifecycle, as Chrome's names them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum State {
    #[default]
    Active,
    Passive,
    Hidden,
    Frozen,
}

/// What's so of a page and its device now: whether it's `seen`, has the keyboard (`focused`), whether its device says
/// its person is away (`idle`), when the page was last `touched`, whether something keeps it `awake` (a call, a live
/// video), and the time `at`, all in ms on its clock.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Now {
    pub at: u64,
    pub seen: bool,
    pub focused: bool,
    pub idle: bool,
    pub touched: Option<u64>,
    pub awake: bool,
}

impl Now {
    /// Whether its person is away: its device says so, and they haven't touched the page for `AWAY`.
    pub fn away(&self) -> bool {
        self.idle && self.touched.is_none_or(|touched| self.at.saturating_sub(touched) >= AWAY)
    }
}

/// What its host does to its page as its state changes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Do {
    /// Tells it `freeze`, then runs nothing of it.
    Freeze,
    /// Tells it `resume`, then what it was sent while frozen.
    Resume,
}

/// A page's lifecycle: its state, since when it's been hidden, while it is, and when its person is away if nobody
/// touches it, while its device says they are.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Lifecycle {
    pub state: State,
    hidden_since: Option<u64>,
    away_at: Option<u64>,
}

impl Lifecycle {
    /// Its state as `now` says, and what its host does to its page as it changes.
    pub fn step(&mut self, now: Now) -> Option<Do> {
        self.hidden_since = if now.seen { None } else { Some(self.hidden_since.unwrap_or(now.at)) };
        let hidden_long = self.hidden_since.is_some_and(|since| now.at.saturating_sub(since) >= FREEZE_AFTER);
        self.away_at = (now.idle && !now.away()).then(|| now.touched.unwrap_or(now.at) + AWAY);
        let frozen = !now.awake && (now.away() || hidden_long);
        let was = std::mem::replace(
            &mut self.state,
            match (frozen, now.seen, now.focused) {
                (true, ..) => State::Frozen,
                (false, false, _) => State::Hidden,
                (false, true, true) => State::Active,
                (false, true, false) => State::Passive,
            },
        );
        match (was == State::Frozen, frozen) {
            (false, true) => Some(Do::Freeze),
            (true, false) => Some(Do::Resume),
            _ => None,
        }
    }

    /// When, in ms on its clock, it's next stepped if nothing else changes first: once it's been hidden for
    /// `FREEZE_AFTER`, or once its person is away, untouched for `AWAY`.
    pub fn due(&self) -> Option<u64> {
        let hidden = self.hidden_since.filter(|_| self.state == State::Hidden).map(|since| since + FREEZE_AFTER);
        hidden.into_iter().chain(self.away_at).min()
    }
}

/// What's sent to a page, held while it's frozen and let go of, in order, as it's resumed.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Held<T> {
    pub frozen: bool,
    pub held: Vec<T>,
}

impl<T> Default for Held<T> {
    fn default() -> Self {
        Held { frozen: false, held: Vec::new() }
    }
}

impl<T> Held<T> {
    /// `sent` for the page: given back to go to it now, or held while it's frozen.
    pub fn send(&mut self, sent: T) -> Option<T> {
        if self.frozen {
            self.held.push(sent);
            return None;
        }
        Some(sent)
    }

    /// It's frozen: nothing more goes to it.
    pub fn freeze(&mut self) {
        self.frozen = true;
    }

    /// It's resumed: what was held for it goes to it now, after its `resume`.
    pub fn resume(&mut self) -> Vec<T> {
        self.frozen = false;
        std::mem::take(&mut self.held)
    }
}
