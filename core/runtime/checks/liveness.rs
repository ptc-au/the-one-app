//! A server's liveness check, checked in every run: `cargo test -p runtime --test liveness`.
//!
//! Time passes a look at a time (`EVERY`), each look passing or not, as the outside world chooses: a server may hang
//! at any look, after which none passes. It's decided by `liveness.rs`' own `passing` and `exits`. In every run:
//! - a server that hung says it's here for no longer than `STALE` after its last look passed;
//! - it exits within `RESTART` and a look of its last passing;
//! - one whose looks pass at least once in every `RESTART` never exits.
use runtime::serve::liveness::{EVERY, RESTART, STALE, exits, passing};
use stateright::{Checker, Model, Property};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct State {
    /// Looks so far, and the look it last passed at.
    now: u32,
    passed: u32,
    hung: bool,
    exited: bool,
    /// The longest it went between passes, in looks.
    longest: u32,
}

const LOOKS: u32 = 30;

fn at(looks: u32) -> Duration {
    EVERY * looks
}

struct Liveness;

impl Model for Liveness {
    type State = State;
    type Action = (bool, bool);

    fn init_states(&self) -> Vec<State> {
        vec![State { now: 0, passed: 0, hung: false, exited: false, longest: 0 }]
    }

    /// Whether the next look passes, and whether it hangs before it.
    fn actions(&self, state: &State, actions: &mut Vec<(bool, bool)>) {
        if state.exited || state.now >= LOOKS {
            return;
        }
        if !state.hung {
            actions.extend([(true, false), (false, false)]);
        }
        actions.push((false, true));
    }

    fn next_state(&self, state: &State, (passes, hangs): (bool, bool)) -> Option<State> {
        let mut next = state.clone();
        next.now += 1;
        next.hung |= hangs;
        if passes {
            next.passed = next.now;
        }
        next.longest = next.longest.max(next.now - next.passed);
        next.exited = exits(at(next.passed), at(next.now));
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a server says it's here no longer than STALE after it last passed", |_, s: &State| {
                !passing(at(s.passed), at(s.now)) || at(s.now - s.passed) < STALE
            }),
            Property::always("one that hung exits within RESTART and a look", |_, s: &State| {
                !s.hung || s.exited || at(s.now - s.passed) < RESTART + EVERY
            }),
            Property::always("one that passes once in every RESTART never exits", |_, s: &State| {
                !s.exited || at(s.longest) >= RESTART
            }),
            Property::sometimes("one that hung exits", |_, s: &State| s.hung && s.exited),
        ]
    }
}

#[test]
fn liveness_exits_only_when_stuck() {
    let checker = Liveness.checker().spawn_bfs().join();
    checker.assert_properties();
    eprintln!("{} states", checker.unique_state_count());
}
