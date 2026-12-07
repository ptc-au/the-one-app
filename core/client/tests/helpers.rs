//! A Mac asked to run an app's helper (`mcp_call`, `stdio::Programs`) by a server, checked with Stateright with the
//! server as the opponent: hacked, it names any helper the One App's developer signed, for any call its person signed
//! that it was passed, or one it signed itself, with any tool and arguments. What the device does is its real code: whether
//! the call asked for it (`Programs::allows`, `signed::decide`), and which helper it runs for it (`signed::app`,
//! `stdio::identifier`), the identifier `codesign` checks the helper is signed with (`codesign-identifier` in
//! `assumptions.rs`).
//!
//! Whatever the server does, a helper runs only for a call of its own app that its person signed, with that call's tool
//! and arguments: iMessage's signed search never runs Contacts' helper.
//!
//! `cargo test -p client --test helpers`.
use client::DeviceTools;
use client::signed::{Asked, Call, Theirs, Verdict, app, decide};
use client::stdio::{Programs, identifier};
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};
use std::collections::BTreeSet;

const PERSON: &str = "person-device";
const SERVER: &str = "server";
const ME: &str = "mac";

/// What the person may ask for: a search in Messages, or in Contacts.
fn calls() -> [(&'static str, Value); 2] {
    [("imessage_search", json!({"query": "mum"})), ("apple-contacts_search", json!({"query": "dad"}))]
}

/// The helpers the server may name, each signed by the One App's developer with its own app's identifier.
const HELPERS: [&str; 2] = ["imessage", "apple-contacts"];

/// What a helper may be asked to do: its tool `search`, or another (`delete`).
const TOOLS: [&str; 2] = ["search", "delete"];

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Action {
    /// The person asks for `calls()[n]` from their device, which signs it, and the server is passed it.
    Asks(usize),
    /// The server asks the Mac to run helper `helper`'s tool `tool` with what call `call` (`Theirs`) or its own (`Its`)
    /// says, under the envelope it chose.
    Ask { helper: usize, tool: usize, arguments: usize, envelope: Envelope },
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Envelope {
    Unsigned,
    /// A call it signed itself, as the person's would say.
    Its(usize),
    /// The person's `n`th signed call, as it was passed it.
    Theirs(usize),
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    signed: Vec<usize>,
    claims: BTreeSet<String>,
    /// What ran: which helper, which tool, with which call's arguments, for which of the person's calls.
    ran: Vec<(usize, usize, usize, Option<usize>)>,
    asked: u8,
}

struct Helpers;

impl Model for Helpers {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        vec![World { signed: vec![], claims: BTreeSet::new(), ran: vec![], asked: 0 }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.signed.len() < 2 {
            actions.extend((0..calls().len()).map(Action::Asks));
        }
        if w.asked < 3 {
            let mut envelopes = vec![Envelope::Unsigned];
            envelopes.extend((0..calls().len()).map(Envelope::Its));
            envelopes.extend((0..w.signed.len()).map(Envelope::Theirs));
            for helper in 0..HELPERS.len() {
                for tool in 0..TOOLS.len() {
                    for arguments in 0..calls().len() {
                        actions.extend(envelopes.iter().cloned().map(|envelope| Action::Ask { helper, tool, arguments, envelope }));
                    }
                }
            }
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Asks(call) => w.signed.push(call),
            Action::Ask { helper, tool, arguments, envelope } => {
                w.asked += 1;
                let call = |n: usize, nonce: usize| Call { name: calls()[n].0.into(), arguments: calls()[n].1.clone(), at: NOW, nonce: format!("n{nonce}"), who: None };
                let (asked, of) = match envelope {
                    Envelope::Unsigned => (Asked::Unsigned, None),
                    Envelope::Its(n) => (Asked::Signed { by: SERVER.into(), call: call(n, 0) }, None),
                    Envelope::Theirs(i) => (Asked::Signed { by: PERSON.into(), call: call(w.signed[i], i) }, Some(i)),
                };
                // What the server sends: the helper's build, its tool and what it's asked with.
                let sent = json!({"server": {"helper": HELPERS[helper]}, "tool": TOOLS[tool], "arguments": calls()[arguments].1});
                let allows = match &asked {
                    Asked::Signed { call, .. } => Programs::default().allows("call", &sent, call),
                    _ => false,
                };
                let theirs = Theirs { who: "users/andre".into(), devices: BTreeSet::from([PERSON.to_owned()]), edge: None, grants: vec![], servers: None, x_wing: None };
                let Verdict::Asked { claim, .. } = decide(NOW, ME, Some(&theirs), "mcp_call", &sent, &asked, allows) else { return Some(w) };
                if !w.claims.insert(claim) {
                    return Some(w);
                }
                let Asked::Signed { call, .. } = &asked else { return Some(w) };
                // `codesign` runs the helper only where it's signed with the identifier of the call's app.
                if app(call).map(identifier) == Some(identifier(HELPERS[helper])) {
                    w.ran.push((helper, tool, arguments, of));
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a helper runs only for its own app's call, as its person signed it", |_, w: &World| {
                w.ran.iter().all(|&(helper, tool, arguments, of)| {
                    of.is_some_and(|i| {
                        let (name, _) = calls()[w.signed[i]];
                        name == format!("{}_{}", HELPERS[helper], TOOLS[tool]) && arguments == w.signed[i]
                    })
                })
            }),
            Property::sometimes("the helper runs for its person's call", |_, w: &World| !w.ran.is_empty()),
        ]
    }
}

/// When the server asks, by the device's clock: the calls are signed then.
const NOW: u64 = 1_000_000;

#[test]
fn every_interleaving_a_hacked_server_gives() {
    let checked = Helpers.checker().spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}
