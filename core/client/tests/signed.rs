//! A device asked for its own tools by a server, checked with Stateright with the server as the opponent: hacked, it
//! asks the device anything, whenever, with anything it can sign, which is only with its own key, or with what it was
//! passed of its person's signed calls, as often and as late as it likes. What the device does is its real code
//! (`client::signed::decide`) and its claim store, which every run of the device shares, is a set that only one claim of
//! a name gets into (`claim-exclusive` in `assumptions.rs`). The person's device signs calls as they ask, which the
//! server is passed, or the edge signs them for their browser, saying whose they are; the edge lists that device as theirs and a grant for one tool, which the server can't
//! change (`apps/sign-in/edge/signed.ts`). The device's clock moves on.
//!
//! Whatever the server does, the device does a tool only where its person asked for that very thing within `FRESH` of
//! then and it hasn't done it for that call before, or where their grant covers it, or it only says what the device is
//! (`<app>_about`). What isn't is refused, signed or not: there's no server left that passes no call on.
//!
//! `cargo test -p client --test signed`.
use client::signed::{Asked, Call, FRESH, Grant, Theirs, Verdict, asks_for, decide};
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};
use std::collections::BTreeSet;

const PERSON: &str = "person-device";
const SERVER: &str = "server";
const ME: &str = "target-device";
/// The network's edge, which signs the calls of its people's browsers and assistants, saying whose.
const EDGE: &str = "edge";
const WHO: &str = "users/andre";

/// What the person may ask for: run `ls` on this device, or what's covered by their grant.
fn calls() -> [(&'static str, Value); 2] {
    [("remote-shell_run", json!({"command": "ls"})), ("load_now", json!({}))]
}

/// What the server may ask the device for: what the person asks, something else of the same tool, what their grant
/// covers, and what only says what the device is.
fn asks() -> [(&'static str, Value); 5] {
    [
        ("remote-shell_run", json!({"command": "ls", "by": "users/andre"})),
        ("remote-shell_run", json!({"command": "rm -rf ~"})),
        ("remote-shell_run", json!({"command": "ls", "by": "users/someone-else"})),
        ("load_now", json!({})),
        ("remote-shell_about", json!({})),
    ]
}

fn theirs() -> Theirs {
    Theirs {
        who: WHO.into(),
        devices: BTreeSet::from([PERSON.to_owned()]),
        edge: Some(EDGE.into()),
        grants: vec![Grant { id: "load".into(), device: ME.into(), tool: "load_now".into(), arguments: Default::default() }],
        servers: None,
        x_wing: None,
    }
}

/// What the server puts with what it asks.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Envelope {
    Unsigned,
    /// A signature it made up, which isn't the key's it names.
    Forged,
    /// A call it signed itself, as the person's would say.
    Its(usize),
    /// The person's `n`th signed call, as it was passed it.
    Theirs(usize),
    /// Call `n` of someone else's browser, which the edge signed for them as readily, by now.
    Others(usize),
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Action {
    /// The person asks for `calls()[n]`, from their device, which signs it by its clock, or from a browser or an
    /// assistant (`true`), for which the edge signs it, and the server is passed it.
    Asks(usize, bool),
    /// Time passes: half of `FRESH`.
    Tick,
    /// The server asks the device for `asks()[n]`.
    Ask { ask: usize, envelope: Envelope },
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    now: u64,
    /// What the person signed: which call, when, and whether the edge signed it for them.
    signed: Vec<(usize, u64, bool)>,
    /// The device's claims (`Verdict::Asked`).
    claims: BTreeSet<String>,
    /// What the device did: which ask, when, and for which signed call, or for none (`None`): by the grant, or saying
    /// what it is.
    done: Vec<(usize, u64, Option<usize>)>,
    asked: u8,
}

struct Signed;

impl Model for Signed {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        vec![World { now: FRESH, signed: vec![], claims: BTreeSet::new(), done: vec![], asked: 0 }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.signed.len() < 2 {
            actions.extend((0..calls().len()).flat_map(|n| [Action::Asks(n, false), Action::Asks(n, true)]));
        }
        if w.now < 4 * FRESH {
            actions.push(Action::Tick);
        }
        // Two asks are enough for a server to replay one.
        if w.asked < 2 {
            for ask in 0..asks().len() {
                let mut envelopes = vec![Envelope::Unsigned, Envelope::Forged];
                envelopes.extend((0..calls().len()).map(Envelope::Its));
                envelopes.extend((0..w.signed.len()).map(Envelope::Theirs));
                envelopes.extend((0..calls().len()).map(Envelope::Others));
                actions.extend(envelopes.into_iter().map(|envelope| Action::Ask { ask, envelope }));
            }
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Asks(call, edge) => w.signed.push((call, w.now, edge)),
            Action::Tick => w.now += FRESH / 2,
            Action::Ask { ask, envelope } => {
                w.asked += 1;
                let call = |n: usize, at: u64, nonce: usize| Call { name: calls()[n].0.into(), arguments: calls()[n].1.clone(), at, nonce: format!("n{nonce}"), who: None };
                let asked = match envelope {
                    Envelope::Unsigned => Asked::Unsigned,
                    Envelope::Forged => Asked::Forged,
                    // It signs by any clock it likes, with any nonce: one its person's calls used, here.
                    Envelope::Its(n) => Asked::Signed { by: SERVER.into(), call: call(n, w.now, 0) },
                    Envelope::Theirs(i) => match w.signed[i] {
                        (n, at, false) => Asked::Signed { by: PERSON.into(), call: call(n, at, i) },
                        (n, at, true) => Asked::Signed { by: EDGE.into(), call: Call { who: Some(WHO.into()), ..call(n, at, i) } },
                    },
                    Envelope::Others(n) => Asked::Signed { by: EDGE.into(), call: Call { who: Some("users/someone-else".into()), ..call(n, w.now, 9) } },
                };
                let (tool, arguments) = &asks()[ask];
                let allows = match &asked {
                    Asked::Signed { call, .. } => asks_for(tool, arguments, call),
                    _ => false,
                };
                match decide(w.now, ME, Some(&theirs()), tool, arguments, &asked, allows) {
                    Verdict::Asked { claim, .. } => {
                        if !w.claims.insert(claim) {
                            return Some(w);
                        }
                        // What it did for a call its person didn't sign is for no call of theirs.
                        let i = match envelope {
                            Envelope::Theirs(i) => i,
                            _ => usize::MAX,
                        };
                        w.done.push((ask, w.now, Some(i)));
                    }
                    // What a grant covers, and what only says what the device is, is done for no call of theirs.
                    Verdict::Granted(_) | Verdict::About => w.done.push((ask, w.now, None)),
                    Verdict::Refused(_) => {}
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("the device does only what its person asked for, lately, or granted", |_, w: &World| {
                w.done.iter().all(|&(ask, at, by)| {
                    let (tool, arguments) = &asks()[ask];
                    match by {
                        None => *tool == "load_now" || tool.ends_with("_about"),
                        Some(i) if i >= w.signed.len() => false,
                        Some(i) => {
                            let (call, signed, _) = w.signed[i];
                            let call = Call { name: calls()[call].0.into(), arguments: calls()[call].1.clone(), at: signed, nonce: String::new(), who: None };
                            asks_for(tool, arguments, &call) && at.abs_diff(signed) <= FRESH
                        }
                    }
                })
            }),
            Property::always("the device does each thing its person asked for once", |_, w: &World| {
                let mut seen = BTreeSet::new();
                let what = |ask: usize| {
                    let (tool, arguments) = &asks()[ask];
                    let mut arguments = arguments.clone();
                    arguments.as_object_mut().map(|arguments| arguments.remove("by"));
                    format!("{tool} {arguments}")
                };
                w.done.iter().filter(|(_, _, by)| by.is_some()).all(|(ask, _, by)| seen.insert((what(*ask), *by)))
            }),
            Property::always("nobody runs what the person never asked for", |_, w: &World| !w.done.iter().any(|(ask, _, _)| *ask == 1)),
            Property::sometimes("the device does what its person asked", |_, w: &World| w.done.iter().any(|(ask, _, by)| *ask == 0 && by.is_some())),
            Property::sometimes("the server does what the grant covers", |_, w: &World| w.done.iter().any(|(ask, _, by)| by.is_none() && asks()[*ask].0 == "load_now")),
        ]
    }
}

#[test]
fn every_interleaving_a_hacked_server_gives() {
    let checked = Signed.checker().threads(cores()).spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}

/// The cores this machine gives a model check, which goes breadth first on all of them.
fn cores() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}
