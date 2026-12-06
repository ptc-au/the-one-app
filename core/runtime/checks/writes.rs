//! Writes kept by their idempotency keys, checked in every interleaving: `cargo test -p runtime --test writes`.
//!
//! A network has one server at a time: the main one, and the Cloudflare server that replaces it once it's gone, each
//! with its own store of keys, as `writes.rs`' `Store` keeps them, decided by `claimed`. A key's call is asked several
//! times (a page asking again), and a fourth ask says the same key for another call. Each ask may reach either server
//! that's up, as a device still reaching one the edge has cut off does. A server runs a write only while it holds the
//! lease, which the edge gives the active one; it may lapse at any time. The outside world is the opponent: a server
//! crashes and starts again (its store kept, its lease gone), and the edge moves the active server to the other, a new
//! epoch, only once the active one's lease has lapsed (`core/edge/checks/keepalive.ts` checks the edge does). In every run:
//! - no two servers hold the lease at once, and a write starts only on one that holds it;
//! - on each server, a key runs one call, once, however often it restarts;
//! - an ask answered from what was kept gets what that run answered, and only for that call;
//! and the one gap is reachable: a failover in the middle of a write runs it again on the replacement.
use runtime::serve::writes::{Claim, claimed, done, running};
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};

const ACTOR: &str = "users/a";
const SERVERS: usize = 2;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Ask {
    Waiting,
    /// Running on a server.
    Running(usize),
    /// Answered what it ran on a server, which it keeps there before the answer goes out.
    Ran(usize, u8),
    Claimed(Claim),
    Crashed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Server {
    up: bool,
    leased: bool,
    /// Its store's record of the key, as JSON.
    kept: Option<String>,
    /// How many times each call ran here.
    runs: [u8; 2],
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct State {
    servers: Vec<Server>,
    active: usize,
    asks: Vec<Ask>,
    crashes: u8,
    failovers: u8,
    lapses: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Action {
    Claim(usize, usize),
    Finish(usize),
    Crash(usize),
    Start(usize),
    Lease,
    Lapse,
    Failover,
}

struct Writes {
    calls: Vec<usize>,
}

fn asked(call: usize) -> &'static str {
    ["call", "another"][call]
}

impl Model for Writes {
    type State = State;
    type Action = Action;

    fn init_states(&self) -> Vec<State> {
        let server = |up| Server { up, leased: false, kept: None, runs: [0, 0] };
        vec![State {
            servers: vec![server(true), server(false)],
            active: 0,
            asks: vec![Ask::Waiting; self.calls.len()],
            crashes: 1,
            failovers: 1,
            lapses: 1,
        }]
    }

    fn actions(&self, state: &State, actions: &mut Vec<Action>) {
        for (i, ask) in state.asks.iter().enumerate() {
            match ask {
                Ask::Waiting => {
                    for s in 0..SERVERS {
                        if state.servers[s].up {
                            actions.push(Action::Claim(i, s));
                        }
                    }
                }
                Ask::Running(_) => actions.push(Action::Finish(i)),
                _ => {}
            }
        }
        for s in 0..SERVERS {
            if state.servers[s].up && state.crashes > 0 {
                actions.push(Action::Crash(s));
            }
            if !state.servers[s].up && (s == state.active || state.failovers == 0) {
                actions.push(Action::Start(s));
            }
        }
        let active = &state.servers[state.active];
        if active.up && !active.leased {
            actions.push(Action::Lease);
        }
        if active.leased && state.lapses > 0 {
            actions.push(Action::Lapse);
        }
        if !active.leased && state.failovers > 0 {
            actions.push(Action::Failover);
        }
    }

    fn next_state(&self, state: &State, action: Action) -> Option<State> {
        let mut next = state.clone();
        match action {
            Action::Claim(i, s) => {
                let call = asked(self.calls[i]);
                let server = &mut next.servers[s];
                next.asks[i] = if !server.leased {
                    Ask::Claimed(Claim::NotRun(14, "WRITE_NOT_RUN", String::new()))
                } else {
                    match &server.kept {
                        None => {
                            server.kept = Some(running(ACTOR, call).to_string());
                            Ask::Running(s)
                        }
                        Some(record) => match claimed(Some(&serde_json::from_str::<Value>(record).unwrap()), ACTOR, call) {
                            Claim::Run => unreachable!("a record is never run over"),
                            claim => Ask::Claimed(claim),
                        },
                    }
                };
            }
            Action::Finish(i) => {
                let Ask::Running(s) = state.asks[i] else { unreachable!() };
                let call = self.calls[i];
                let server = &mut next.servers[s];
                server.runs[call] += 1;
                let ran = server.runs[call];
                server.kept = Some(done(ACTOR, asked(call), Some(json!({ "result": { "ran": ran } })), None).to_string());
                next.asks[i] = Ask::Ran(s, ran);
            }
            Action::Crash(s) => {
                next.crashes -= 1;
                next.servers[s].up = false;
                next.servers[s].leased = false;
                for ask in &mut next.asks {
                    if *ask == Ask::Running(s) {
                        *ask = Ask::Crashed;
                    }
                }
            }
            Action::Start(s) => next.servers[s].up = true,
            Action::Lease => next.servers[state.active].leased = true,
            Action::Lapse => {
                next.lapses -= 1;
                next.servers[state.active].leased = false;
            }
            Action::Failover => {
                next.failovers -= 1;
                next.active = 1 - state.active;
                next.servers[next.active].up = true;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("no two servers hold the lease at once", |_, s: &State| {
                s.servers.iter().filter(|server| server.leased).count() <= 1
            }),
            Property::always("on each server, a key runs one call, once", |_, s: &State| {
                s.servers.iter().all(|server| server.runs[0] + server.runs[1] <= 1)
            }),
            Property::always("what's answered from what's kept is what that run answered, to that call", |m, s: &State| {
                s.asks.iter().enumerate().all(|(i, ask)| match ask {
                    Ask::Claimed(Claim::Answer(kept)) => {
                        kept["result"]["ran"] == 1 && s.servers.iter().any(|server| server.runs[m.calls[i]] == 1)
                    }
                    Ask::Claimed(Claim::Sealed(_)) => false,
                    _ => true,
                })
            }),
            Property::sometimes("asked again after a restart, it's answered what was kept", |_, s: &State| {
                s.crashes == 0 && s.failovers > 0 && s.asks.iter().any(|ask| matches!(ask, Ask::Claimed(Claim::Answer(_))))
            }),
            Property::sometimes("an ask while it runs is told it's still being done", |_, s: &State| {
                s.asks.iter().any(|ask| matches!(ask, Ask::Claimed(Claim::NotRun(10, "WRITE_NOT_RUN", _))))
            }),
            Property::sometimes("the gap: a failover in the middle of a write runs it again", |_, s: &State| {
                s.servers.iter().filter(|server| server.runs[0] == 1).count() == 2
            }),
        ]
    }
}

#[test]
fn writes_run_once_per_key_on_the_one_server() {
    let checker = Writes { calls: vec![0, 0, 0, 1] }.checker().spawn_bfs().join();
    checker.assert_properties();
    eprintln!("{} states", checker.unique_state_count());
}
