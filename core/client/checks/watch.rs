//! A client telling its servers what its views read, so each tells it only of a change to that (`client::watched`),
//! checked with Stateright in every order a network that reorders and holds up messages could deliver them in. What the
//! client says and asks again is its real code (`Watched`), and what a server tells is its real filter (`tells`). The
//! client's view opens two tools of one app, each read from whichever server and kept as the client keeps an answer
//! (a later ask's answer is never replaced by an earlier one's); two servers write either tool and tell, from the
//! watchers they know at the time, after the write is in. The servers share one database (`Database`), so a read on
//! either sees every write before it.
//!
//! A server may restart and forget the client, and the client then connects to it again to ask (`Client::opened`):
//! it asks over the new connection at once, telling the server it watches beside the ask, not before it, and once the
//! server has answered that, reads again what it told it it reads and what it asked there, as a client subscribes
//! again and then reads. The model has the server forget as the client connects, once, while nothing is on the wire.
//! 
//!
//! Every message arrives, in any order: a lost one is a change missed until the view's answer is stale (`STALE_TIME`
//! in `cache.rs`), as before. Once nothing is on its way, what the view shows is what the database holds.
//!
//! `cargo test -p client --test watch`.
use client::watched::{Watched, tells};
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

const TOOLS: [&str; 2] = ["notes_list", "notes_count"];
const APP: &str = "notes";
const USER: &str = "users/andre";

#[derive(Clone, Debug, Hash, PartialEq, Eq, PartialOrd, Ord)]
enum Message {
    /// The client says what it reads to a server, the `round`th time.
    Watch { server: usize, reads: BTreeSet<String>, round: u64 },
    /// A server answered it.
    Watched { round: u64 },
    /// The client asks for a tool's answer, its `ask`th ask of it.
    Read { tool: usize, ask: u8 },
    Answer { tool: usize, value: u8, ask: u8 },
    /// A server tells the client the app's tools changed.
    Changed,
    /// A new connection to a server tells it the client watches, with what it reads (`Client::watching_over`).
    Connect { server: usize, reads: BTreeSet<String> },
    /// The server answered it, which the client hears with what it said it reads.
    Connected { reads: BTreeSet<String> },
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    /// What the database holds of each tool.
    database: [u8; 2],
    writes: u8,
    /// What each server knows the client reads.
    servers: [BTreeSet<String>; 2],
    /// The writes each server has yet to tell of.
    telling: [u8; 2],
    /// What the view opened, and what it was answered of each, by the ask that answered it.
    opened: [bool; 2],
    shown: BTreeMap<usize, (u8, u8)>,
    asks: [u8; 2],
    watched: Watched,
    /// Each round said, with how many servers answered it.
    rounds: BTreeMap<u64, u8>,
    /// Whether the client has connected again to a server that forgot it, and the tools it asked over that connection
    /// before the server answered its watch (`Reached::unwatched`).
    reconnected: bool,
    unwatched: BTreeSet<usize>,
    wire: Vec<Message>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Action {
    Open(usize),
    Write { server: usize, tool: usize },
    Tell(usize),
    /// A server restarts and forgets the client, which connects to it again to ask for `tool`.
    Reconnect { server: usize, tool: usize },
    Deliver(usize),
}

/// What's changed of the real code, which the check must catch.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Mutant {
    None,
    /// Nothing newly read is asked again once every server knows it.
    NoReadAgain,
    /// A server tells only of exactly the tool named, so an app's change reaches nobody.
    ExactToolsOnly,
    /// The client never says what it reads.
    NeverSays,
    /// Nothing is asked again once a new connection's server heard the client watching.
    NoReadAgainOnConnect,
}

struct Watch {
    mutant: Mutant,
}

impl Watch {
    fn send(mut w: World, message: Message) -> World {
        w.wire.push(message);
        w.wire.sort();
        w
    }

    fn ask(mut w: World, tool: usize) -> World {
        w.asks[tool] += 1;
        let ask = w.asks[tool];
        Self::send(w, Message::Read { tool, ask })
    }

    /// The client's views now read what they were answered: it says so, as `Client::reading`.
    fn reading(&self, mut w: World) -> World {
        if self.mutant == Mutant::NeverSays {
            return w;
        }
        let reads = w.shown.keys().map(|tool| TOOLS[*tool].to_owned()).collect();
        if let Some((round, reads)) = w.watched.reading(reads) {
            w.rounds.insert(round, 0);
            for server in 0..2 {
                w = Self::send(w, Message::Watch { server, reads: reads.clone(), round });
            }
        }
        w
    }
}

impl Model for Watch {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            database: [0, 0],
            writes: 0,
            servers: Default::default(),
            telling: [0, 0],
            opened: [false, false],
            shown: BTreeMap::new(),
            asks: [0, 0],
            watched: Watched::default(),
            rounds: BTreeMap::new(),
            reconnected: false,
            unwatched: BTreeSet::new(),
            wire: Vec::new(),
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        for tool in 0..2 {
            if !w.opened[tool] {
                actions.push(Action::Open(tool));
            }
        }
        if w.writes < 2 {
            for server in 0..2 {
                for tool in 0..2 {
                    actions.push(Action::Write { server, tool });
                }
            }
        }
        for server in 0..2 {
            if w.telling[server] > 0 {
                actions.push(Action::Tell(server));
            }
        }
        // Once, while nothing is on the wire, as a server restarted is found as the client next asks: the bound that
        // keeps the states few enough to check.
        if !w.reconnected && w.wire.is_empty() {
            for server in 0..2 {
                for tool in (0..2).filter(|tool| w.opened[*tool]) {
                    actions.push(Action::Reconnect { server, tool });
                }
            }
        }
        let mut seen = BTreeSet::new();
        for (at, message) in w.wire.iter().enumerate() {
            if seen.insert(message) {
                actions.push(Action::Deliver(at));
            }
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Open(tool) => {
                w.opened[tool] = true;
                return Some(Self::ask(w, tool));
            }
            Action::Write { server, tool } => {
                w.database[tool] += 1;
                w.writes += 1;
                w.telling[server] += 1;
            }
            // A server tells, after the write is in, from the watchers it knows now (`notify` in one_core_iroh).
            Action::Tell(server) => {
                w.telling[server] -= 1;
                let reads = &w.servers[server];
                let told = match self.mutant {
                    Mutant::ExactToolsOnly => tells(Some(USER), Some(reads), None, None, Some(&[APP.to_owned()])),
                    _ => tells(Some(USER), Some(reads), None, Some(APP), None),
                };
                if told {
                    return Some(Self::send(w, Message::Changed));
                }
            }
            Action::Reconnect { server, tool } => {
                w.reconnected = true;
                w.servers[server] = BTreeSet::new();
                let reads = w.watched.reads().clone();
                w = Self::send(w, Message::Connect { server, reads });
                w.unwatched.insert(tool);
                return Some(Self::ask(w, tool));
            }
            Action::Deliver(at) => {
                let message = w.wire.remove(at);
                match message {
                    Message::Watch { server, reads, round } => {
                        w.servers[server] = reads;
                        return Some(Self::send(w, Message::Watched { round }));
                    }
                    Message::Watched { round } => {
                        let answered = w.rounds.entry(round).or_default();
                        *answered += 1;
                        if *answered == 2 {
                            let newly = w.watched.answered(round);
                            if self.mutant != Mutant::NoReadAgain {
                                for tool in 0..2 {
                                    if newly.contains(TOOLS[tool]) {
                                        w = Self::ask(w, tool);
                                    }
                                }
                            }
                        }
                    }
                    Message::Read { tool, ask } => {
                        let value = w.database[tool];
                        return Some(Self::send(w, Message::Answer { tool, value, ask }));
                    }
                    Message::Answer { tool, value, ask } => {
                        let first = !w.shown.contains_key(&tool);
                        if w.shown.get(&tool).is_none_or(|(_, by)| *by < ask) {
                            w.shown.insert(tool, (value, ask));
                        }
                        if first {
                            return Some(self.reading(w));
                        }
                    }
                    Message::Connect { server, reads } => {
                        w.servers[server] = reads.clone();
                        return Some(Self::send(w, Message::Connected { reads }));
                    }
                    Message::Connected { reads } => {
                        let unwatched = std::mem::take(&mut w.unwatched);
                        if self.mutant != Mutant::NoReadAgainOnConnect {
                            for tool in (0..2).filter(|tool| unwatched.contains(tool) || reads.contains(TOOLS[*tool])) {
                                w = Self::ask(w, tool);
                            }
                        }
                    }
                    // The view asks again for each of the app's tools it was answered (`Changed::covers`).
                    Message::Changed => {
                        for tool in w.shown.keys().copied().collect::<Vec<_>>() {
                            w = Self::ask(w, tool);
                        }
                    }
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("once nothing is on its way, the view shows what the database holds", |_, w: &World| {
                !(w.wire.is_empty() && w.telling == [0, 0]) || w.shown.iter().all(|(tool, (value, _))| *value == w.database[*tool])
            }),
            Property::sometimes("a server tells the client of a write", |_, w: &World| w.wire.contains(&Message::Changed)),
        ]
    }
}

fn checked(mutant: Mutant) -> impl Checker<Watch> {
    Watch { mutant }.checker().threads(cores()).spawn_bfs().join()
}

#[test]
fn every_order_the_network_gives() {
    let checked = checked(Mutant::None);
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}

#[test]
fn mutants_are_caught() {
    for mutant in [Mutant::NoReadAgain, Mutant::ExactToolsOnly, Mutant::NeverSays, Mutant::NoReadAgainOnConnect] {
        let checked = checked(mutant);
        assert!(
            checked.discovery("once nothing is on its way, the view shows what the database holds").is_some(),
            "a mutant went uncaught"
        );
    }
}

/// A client from before protocol 10 says nothing of what it reads, and is told everything; one of another person's
/// is told nothing of this person's data, and everyone is told of the network's.
#[test]
fn whom_a_server_tells() {
    let reads: BTreeSet<String> = ["notes_list".to_owned()].into();
    assert!(tells(Some(USER), None, Some(USER), Some("mail"), None));
    assert!(!tells(Some("users/james"), Some(&reads), Some(USER), Some(APP), None));
    assert!(tells(Some("users/james"), Some(&reads), None, Some(APP), None));
    assert!(!tells(Some(USER), Some(&reads), None, Some("note"), None));
    assert!(tells(Some(USER), Some(&reads), None, None, None));
    assert!(!tells(Some(USER), Some(&reads), None, Some(APP), Some(&["notes_count".to_owned()])));
}

/// The cores this machine gives a model check, which goes breadth first on all of them.
fn cores() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}
