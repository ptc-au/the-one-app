//! When the app asks again for what servers said changed (`one::settle`), checked with Stateright in every interleaving
//! of messages and times the environment could give it (`assumptions.rs`): servers say anything changed whenever they
//! like, and the loop is woken at or after the time it asked for, however late, with what was said in between handed to
//! it first. What the loop does with each is its real code (`Settle`).
//!
//! `Old` is the loop as it was before 30 Nov (it asks about everything it heard each time round), which breaks the bound on
//! how often it asks.
//!
//! `cargo test -p app --test settle -- --nocapture`.

#[path = "assumptions.rs"]
mod assumptions;

#[path = "../src/settle.rs"]
mod settle;

use settle::{SETTLE, Settle};
use stateright::{Checker, Model, Property};
use std::time::Duration;

/// The bounds: messages said, and steps of time, each half of `SETTLE` or all of it.
const SAID: u8 = 5;
const STEPS: u8 = 6;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    settle: Settle,
    now: Duration,
    said: u8,
    steps: u8,
    /// When anything was last said, and how many bursts there have been: said with less than `SETTLE` since the one before.
    last: Option<Duration>,
    bursts: u8,
    asked: u8,
    /// Said and not yet asked about.
    waiting: bool,
    /// What was held was asked about with less than `SETTLE` since the last thing said.
    asked_early: bool,
    /// The loop was handed the time at its wake (`elapsed`) and found it too early to say anything.
    stranded: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Action {
    Say,
    Wait(Duration),
    Wake,
}

struct Loop {
    /// The loop as it was: ask about whatever was said, each time it's said.
    old: bool,
}

impl Model for Loop {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            settle: Settle::default(),
            now: Duration::ZERO,
            said: 0,
            steps: 0,
            last: None,
            bursts: 0,
            asked: 0,
            waiting: false,
            asked_early: false,
            stranded: false,
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.said < SAID {
            actions.push(Action::Say);
        }
        if w.steps < STEPS {
            actions.extend([Action::Wait(SETTLE / 2), Action::Wait(SETTLE)]);
        }
        // The loop is woken at or after what it asked for, which it asks for while something waits.
        if !self.old && w.settle.wake().is_some_and(|at| at <= w.now) {
            actions.push(Action::Wake);
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Wait(by) => {
                w.now += by;
                w.steps += 1;
            }
            Action::Say => {
                w.said += 1;
                if w.last.is_none_or(|last| w.now - last >= SETTLE) {
                    w.bursts += 1;
                }
                w.last = Some(w.now);
                w.waiting = true;
                let ask = if self.old { true } else { w.settle.heard(w.now) };
                if ask {
                    w.asked += 1;
                    w.waiting = false;
                }
            }
            Action::Wake => {
                if w.settle.elapsed(w.now) {
                    w.asked += 1;
                    // What's asked about now was said at least `SETTLE` ago, as nothing said since.
                    w.asked_early |= w.last.is_some_and(|last| w.now - last < SETTLE);
                    w.waiting = false;
                } else if w.settle.wake().is_some_and(|at| at <= w.now) {
                    w.stranded = true;
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            // Whatever it waits for, it asks for a wake to ask about it.
            Property::always("what's said is asked about, or a wake is asked for", |_, w: &World| !w.waiting || w.settle.wake().is_some()),
            // Asking about what was said after it last asked comes only once nothing has been said for `SETTLE`.
            Property::always("what's held is asked about only when it's quiet", |_, w: &World| !w.asked_early),
            // A burst is asked about at once and once more at its end.
            Property::always("at most two asks a burst", |_, w: &World| w.asked <= 2 * w.bursts),
            Property::always("a wake that's due does something", |_, w: &World| !w.stranded),
        ]
    }
}

/// The loop as it is: it asks once at the start of a burst and once at its end, never while it's busy.
#[test]
fn settled() {
    assert!(!assumptions::ASSUMPTIONS.is_empty());
    let checked = Loop { old: false }.checker().spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}

/// Why the rule matters: asking about everything each time it's said asks as many times as it's said.
#[test]
fn old() {
    let checked = Loop { old: true }.checker().spawn_bfs().join();
    let path = checked.discovery("at most two asks a burst").expect("the bound matters");
    println!("{:?}", path.into_actions());
}

#[path = "../../../tooling/explore/pure.rs"]
mod pure;

/// Its step functions (`// @pure`) do no I/O themselves.
#[test]
fn pure() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}
