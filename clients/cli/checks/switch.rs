//! A network's servers switching between One Core's server and the runtime's (`serving/switch.rs`), checked with
//! Stateright in every order two servers could start, crash and be seen in, while the network's `network/server` flips
//! back and forth. What decides is the real `runs::proceeds`; the rest is the environment, bound only by what
//! `checks/assumptions` says of it:
//!
//! - the bucket reads what was written (a server's `servers/<key>/runs`, `network/server`);
//! - a server that passed its check is seen at the network's edge (starting) before what it said it's starting is
//!   older than `SEEN_WITHIN`, so another sees it as here until it's gone;
//! - a server that crashed may be seen as here for a while, or not at all.
//!
//! Invariant: two servers never serve the network (are ready) on different servers at once.
//!
//! `cargo test -p cli --test switch`.
#[path = "../src/serving/runs.rs"]
mod runs;

use runs::{Other, Runs, proceeds};
use stateright::{Checker, Model, Property};

const SERVERS: usize = 2;
const FLIPS: u8 = 2;

/// A server, as its program starts it (`Asking::chosen`) and as it runs.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
enum Server {
    Stopped,
    /// Read `network/server`.
    Read(Runs),
    /// Said which it's starting (`servers/<key>/runs`).
    Said(Runs),
    /// Read `network/server` again.
    Checking(Runs, Runs),
    /// Passed its check and started, not seen at the edge yet.
    Launched(Runs),
    /// Seen at the edge, starting.
    Starting(Runs),
    /// Ready: it serves the network.
    Ready(Runs),
}

impl Server {
    /// Whether the edge sees it: starting or ready.
    fn seen(self) -> bool {
        matches!(self, Server::Starting(_) | Server::Ready(_))
    }
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    network: Runs,
    flips: u8,
    servers: [Server; SERVERS],
    /// What each said it's starting, and whether that's recent (`SEEN_WITHIN`).
    said: [Option<(Runs, bool)>; SERVERS],
    /// Whether a crashed server is still seen as here (connected within `LEFT`).
    lingers: [bool; SERVERS],
}

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
enum Action {
    Flip,
    Step(usize),
    Crash(usize),
    /// What a server said goes stale, or a crashed one stops being seen.
    Forget(usize),
}

struct Switching;

impl Model for Switching {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        // Every server on One Core's, from before anything said which it runs.
        vec![World {
            network: Runs::Elixir,
            flips: 0,
            servers: [Server::Ready(Runs::Elixir); SERVERS],
            said: [None; SERVERS],
            lingers: [false; SERVERS],
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.flips < FLIPS {
            actions.push(Action::Flip);
        }
        for i in 0..SERVERS {
            if !matches!(w.servers[i], Server::Ready(_)) {
                actions.push(Action::Step(i));
            }
            if w.servers[i] != Server::Stopped {
                actions.push(Action::Crash(i));
            }
            let stale = w.said[i].is_some_and(|(_, recent)| recent)
                && matches!(w.servers[i], Server::Stopped | Server::Starting(_) | Server::Ready(_));
            if stale || w.lingers[i] {
                actions.push(Action::Forget(i));
            }
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Flip => {
                w.network = if w.network == Runs::Elixir { Runs::Runtime } else { Runs::Elixir };
                w.flips += 1;
            }
            Action::Crash(i) => {
                w.servers[i] = Server::Stopped;
                w.lingers[i] = true;
            }
            Action::Forget(i) => {
                if let Some((_, recent)) = &mut w.said[i] {
                    if !matches!(w.servers[i], Server::Read(_) | Server::Said(_) | Server::Checking(..) | Server::Launched(_)) {
                        *recent = false;
                    }
                }
                w.lingers[i] = false;
            }
            Action::Step(i) => {
                w.servers[i] = match w.servers[i] {
                    Server::Stopped => Server::Read(w.network),
                    Server::Read(mine) => {
                        w.said[i] = Some((mine, true));
                        Server::Said(mine)
                    }
                    Server::Said(mine) => Server::Checking(mine, w.network),
                    Server::Checking(mine, network) => {
                        let others: Vec<Other> = (0..SERVERS)
                            .filter(|j| *j != i)
                            .map(|j| Other {
                                // One that said nothing is One Core's, from before.
                                runs: w.said[j].map_or(Runs::Elixir, |(runs, _)| runs),
                                here: w.servers[j].seen() || w.lingers[j] || w.said[j].is_some_and(|(_, recent)| recent),
                            })
                            .collect();
                        // One that may not start looks again from the start, saying again what it's starting.
                        if proceeds(mine, network, &others) { Server::Launched(mine) } else { Server::Stopped }
                    }
                    Server::Launched(mine) => Server::Starting(mine),
                    Server::Starting(mine) => Server::Ready(mine),
                    Server::Ready(_) => return None,
                };
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("two servers never serve the network on different servers at once", |_, w: &World| {
                let ready = |runs| w.servers.iter().any(|s| *s == Server::Ready(runs));
                !(ready(Runs::Elixir) && ready(Runs::Runtime))
            }),
            Property::sometimes("the network can switch to the runtime", |_, w: &World| {
                w.servers.iter().all(|s| *s == Server::Ready(Runs::Runtime))
            }),
            Property::sometimes("and back", |_, w: &World| {
                w.flips == 2 && w.servers.iter().all(|s| *s == Server::Ready(Runs::Elixir))
            }),
        ]
    }
}

#[test]
fn switch_holds() {
    let checker = Switching.checker().spawn_bfs().join();
    checker.assert_properties();
    println!("{} states", checker.unique_state_count());
}
