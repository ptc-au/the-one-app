//! A device handing its person's keys to the network's servers (`to_servers`), checked with Stateright with a server
//! as the opponent: hacked, it answers what the device asks of it (`encryption_key`'s `access`) with any servers it
//! likes, a stranger of its own among them, as holding an artifact's keys, missing them or holding them and shouldn't,
//! as often as it likes, and puts its stranger on the bucket's list of servers, whose keys it may hold. What the device does is
//! its real code (`should`); the list it checks against is the edge's (`Client::network_servers`), which grows only
//! for an owner's signed `add_server`, whatever the bucket says (`edge-servers-list` in
//! `core/client/checks/assumptions.rs`).
//!
//! Whatever the server says, the stranger is never handed a key, and a server of the network missing them is.
//!
//! `cargo test -p encryption_client --test hand_over`.
use encryption_client::should;
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};

/// The network's servers, `a` and `b`, and the hacked server's stranger, `x`.
const SERVERS: [&str; 3] = ["a", "b", "x"];

fn server(n: usize) -> Value {
    json!({"key": SERVERS[n], "x_wing": format!("{}-x-wing", SERVERS[n])})
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Action {
    /// The server answers with these, by bits over `SERVERS`: holding, missing and extra.
    Says(u8, u8, u8),
    /// The server puts its stranger on the bucket's list, with no owner's signed call: the edge's stays as it was.
    Lists,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    /// The network's list, as its edge has it.
    network: Vec<String>,
    /// Who was handed keys, and whether a server of the network that said it was missing them was.
    handed: Vec<String>,
    answered: Vec<bool>,
    said: u8,
}

struct HandOver;

/// The servers `bits` names.
fn of(bits: u8) -> Vec<Value> {
    (0..SERVERS.len()).filter(|n| bits & (1 << n) != 0).map(server).collect()
}

impl Model for HandOver {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        vec![World { network: vec!["a".into(), "b".into()], handed: vec![], answered: vec![], said: 0 }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.said < 2 {
            for (held, missing, extra) in (0..8).flat_map(|h| (0..8).flat_map(move |m| (0..8).map(move |e| (h, m, e)))) {
                actions.push(Action::Says(held, missing, extra));
            }
            actions.push(Action::Lists);
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        w.said += 1;
        match action {
            // The edge's list grows only for an owner's signed call, which the server holds none of.
            Action::Lists => {}
            Action::Says(held, missing, extra) => {
                let (held, missing, extra) = (of(held), of(missing), of(extra));
                let given = should(&held, &missing, &extra, Some(&w.network));
                w.handed.extend(given.iter().map(|server| server["key"].as_str().unwrap().to_owned()));
                // An honest answer: `b` is missing them and nothing is extra.
                let honest = missing.iter().any(|server| server["key"] == "b") && extra.is_empty();
                w.answered.push(honest && given.iter().any(|server| server["key"] == "b"));
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("no key goes to a server that isn't the network's", |_, w: &World| !w.handed.iter().any(|key| key == "x")),
            Property::sometimes("a server of the network missing them is handed them", |_, w: &World| w.answered.iter().any(|&b| b)),
        ]
    }
}

#[test]
fn every_answer_a_hacked_server_gives() {
    let checked = HandOver.checker().spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}
