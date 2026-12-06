//! Writes kept by their idempotency keys, checked in every interleaving: `cargo test -p runtime --test writes`.
//!
//! Servers asked one key's call, as a page asks it again and a device's hedge asks another server, each claim it in
//! the bucket as `writes.rs`' `keyed` does (a write made only where there's nothing, then a read of what's there,
//! decided by `claimed`), run it, answer, and keep what they answered with `done`. A fourth ask says the same key for
//! another call. The outside world is the opponent: a claim the bucket fails, a server that crashes as it runs or
//! before it keeps its answer, and the keeping lost. In every run:
//! - a key runs one call, once: the first to claim it;
//! - an ask answered from what was kept gets what its run answered, and only for the call that ran.
use runtime::serve::writes::{Claim, claimed, done, running};
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};

const ACTOR: &str = "users/a";

/// Where an ask is.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Ask {
    Waiting,
    Running,
    /// Answered what it ran, which it's to keep.
    Keeping(u8),
    /// Answered: what it ran, or what the claim decided.
    Ran(u8),
    Claimed(Claim),
    Crashed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct State {
    /// What the bucket holds at the key's path, as JSON.
    kept: Option<String>,
    asks: Vec<Ask>,
    /// How many times each call ran: the key's, and another's that says it.
    runs: [u8; 2],
    faults: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Action {
    Claim(usize),
    ClaimFails(usize),
    Finish(usize),
    Keep(usize),
    KeepLost(usize),
    Crash(usize),
}

struct Writes {
    /// Which call each ask is: 0 the key's, 1 another that says the same key.
    calls: Vec<usize>,
    faults: u8,
}

fn asked(call: usize) -> &'static str {
    ["call", "another"][call]
}

impl Model for Writes {
    type State = State;
    type Action = Action;

    fn init_states(&self) -> Vec<State> {
        vec![State { kept: None, asks: vec![Ask::Waiting; self.calls.len()], runs: [0, 0], faults: self.faults }]
    }

    fn actions(&self, state: &State, actions: &mut Vec<Action>) {
        let faults = state.faults > 0;
        for (i, ask) in state.asks.iter().enumerate() {
            match ask {
                Ask::Waiting => {
                    actions.push(Action::Claim(i));
                    if faults {
                        actions.push(Action::ClaimFails(i));
                    }
                }
                Ask::Running => {
                    actions.push(Action::Finish(i));
                    if faults {
                        actions.push(Action::Crash(i));
                    }
                }
                Ask::Keeping(_) => {
                    actions.push(Action::Keep(i));
                    if faults {
                        actions.push(Action::KeepLost(i));
                        actions.push(Action::Crash(i));
                    }
                }
                _ => {}
            }
        }
    }

    fn next_state(&self, state: &State, action: Action) -> Option<State> {
        let mut next = state.clone();
        match action {
            Action::Claim(i) => {
                let call = asked(self.calls[i]);
                match &state.kept {
                    None => {
                        next.kept = Some(running(ACTOR, call).to_string());
                        next.asks[i] = Ask::Running;
                    }
                    Some(record) => {
                        let record: Value = serde_json::from_str(record).unwrap();
                        next.asks[i] = match claimed(Some(&record), ACTOR, call) {
                            Claim::Run => Ask::Running,
                            claim => Ask::Claimed(claim),
                        };
                    }
                }
            }
            Action::ClaimFails(i) => {
                next.faults -= 1;
                next.asks[i] = Ask::Claimed(Claim::NotRun(14, "WRITE_NOT_RUN", String::new()));
            }
            Action::Finish(i) => {
                let call = self.calls[i];
                next.runs[call] += 1;
                next.asks[i] = Ask::Keeping(next.runs[call]);
            }
            Action::Keep(i) => {
                let Ask::Keeping(answer) = state.asks[i] else { unreachable!() };
                let answered = json!({ "result": { "ran": answer } });
                next.kept = Some(done(ACTOR, asked(self.calls[i]), Some(answered), None).to_string());
                next.asks[i] = Ask::Ran(answer);
            }
            Action::KeepLost(i) => {
                let Ask::Keeping(answer) = state.asks[i] else { unreachable!() };
                next.faults -= 1;
                next.asks[i] = Ask::Ran(answer);
            }
            Action::Crash(i) => {
                next.faults -= 1;
                next.asks[i] = Ask::Crashed;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a key runs one call, once", |_, s: &State| s.runs[0] + s.runs[1] <= 1),
            Property::always("what's answered from what's kept is what its run answered, to that call", |m, s: &State| {
                s.asks.iter().enumerate().all(|(i, ask)| match ask {
                    Ask::Claimed(Claim::Answer(kept)) => s.runs[m.calls[i]] == 1 && kept["result"]["ran"] == 1,
                    Ask::Claimed(Claim::Sealed(_)) => false,
                    _ => true,
                })
            }),
            Property::sometimes("an ask again is answered what was kept", |_, s: &State| {
                s.asks.iter().any(|ask| matches!(ask, Ask::Claimed(Claim::Answer(_))))
            }),
            Property::sometimes("an ask again while it runs is told it's still being done", |_, s: &State| {
                s.asks.iter().any(|ask| matches!(ask, Ask::Claimed(Claim::NotRun(10, "WRITE_NOT_RUN", _))))
            }),
        ]
    }
}

#[test]
fn writes_run_once_per_key() {
    let checker = Writes { calls: vec![0, 0, 0, 1], faults: 2 }.checker().spawn_bfs().join();
    checker.assert_properties();
    eprintln!("{} states", checker.unique_state_count());
}
