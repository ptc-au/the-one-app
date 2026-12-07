//! A device that shows a code, asking its network's edge for the answer, checked with Stateright in every interleaving a
//! network that loses, copies and reorders messages could give it. What the device does with an answer is its real
//! code (`client::heard`); then it asks whether it's in, as `Client::admit` does, and is in, or shows a new code. The
//! edge is part of the environment, bound only by its assumptions (`core/edge/sign-in/checks/assumptions.ts`,
//! checked by that edge's own checks):
//!
//! - a code is answered approved, denied or expired once, then forgotten, so an ask after that finds none (`expired_token`);
//! - it makes the device its person's in the same change that approves its code (`answer` in
//!   `core/edge/sign-in/auth.ts`, one D1 batch), so a code is approved only for a device that's placed;
//! - it may say slow down to any ask (RFC 8628 §3.5).
//!
//! `cargo test -p client --test poll`.
use client::{Heard, heard};
use serde_json::json;
use stateright::{Checker, Model, Property};
use std::time::Duration;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Code {
    Waiting,
    Approved,
    Denied,
    /// Expired, or answered and forgotten.
    Forgotten,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Device {
    /// Shows its code, waiting this long between asks.
    Showing(Duration),
    /// Its code ended, and it asks whether it's in.
    Opening,
    In,
    /// Asked for a new code: it's nobody's.
    NewCode,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq, PartialOrd, Ord)]
enum Message {
    Ask,
    Said(&'static str),
    Admit,
    Admitted(bool),
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    code: Code,
    approved: bool,
    placed: bool,
    device: Device,
    /// What's on the wire, in any order.
    wire: Vec<Message>,
    asks: u8,
    lost: u8,
    copied: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Action {
    Approve,
    Place,
    Deny,
    Expire,
    Ask,
    Admit,
    Deliver(usize),
    SlowDown(usize),
    Lose(usize),
    Copy(usize),
}

/// The bounds: how many asks, lost and copied messages one run has.
const ASKS: u8 = 3;
const LOST: u8 = 1;
const COPIED: u8 = 1;

struct Poll {
    /// Whether the edge places the device in the change that approves its code. Without it, as before 30 Nov, the
    /// device was placed by a statement after, which a request could stall before for as long as it liked (nothing
    /// guarantees otherwise), and the edge said approved only once it was placed.
    placed_with_approval: bool,
}

impl Poll {
    fn send(mut world: World, message: Message) -> World {
        world.wire.push(message);
        world.wire.sort();
        world
    }
}

impl Model for Poll {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        let world = World { code: Code::Waiting, approved: false, placed: false, device: Device::Showing(Duration::from_secs(5)), wire: vec![], asks: 0, lost: 0, copied: 0 };
        vec![world]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        match w.code {
            Code::Waiting => actions.extend([Action::Approve, Action::Deny, Action::Expire]),
            Code::Approved => actions.push(Action::Expire),
            _ => {}
        }
        if w.approved && !w.placed {
            actions.push(Action::Place);
        }
        if matches!(w.device, Device::Showing(_)) && w.asks < ASKS {
            actions.push(Action::Ask);
        }
        if w.device == Device::Opening && w.asks < ASKS {
            actions.push(Action::Admit);
        }
        for (i, message) in w.wire.iter().enumerate() {
            actions.push(Action::Deliver(i));
            if *message == Message::Ask && w.code == Code::Waiting {
                actions.push(Action::SlowDown(i));
            }
            if w.lost < LOST {
                actions.push(Action::Lose(i));
            }
            if w.copied < COPIED {
                actions.push(Action::Copy(i));
            }
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Approve => (w.code, w.approved, w.placed) = (Code::Approved, true, self.placed_with_approval),
            Action::Place => w.placed = true,
            Action::Deny => w.code = Code::Denied,
            Action::Expire => w.code = Code::Forgotten,
            Action::Ask => {
                w.asks += 1;
                return Some(Self::send(w, Message::Ask));
            }
            Action::Admit => {
                w.asks += 1;
                return Some(Self::send(w, Message::Admit));
            }
            Action::Lose(i) => {
                w.wire.remove(i);
                w.lost += 1;
            }
            Action::Copy(i) => {
                w.copied += 1;
                let copy = w.wire[i].clone();
                return Some(Self::send(w, copy));
            }
            Action::SlowDown(i) => {
                w.wire.remove(i);
                return Some(Self::send(w, Message::Said("slow_down")));
            }
            Action::Deliver(i) => match w.wire.remove(i) {
                // The edge answers an ask as the assumption says.
                Message::Ask => {
                    let said = match w.code {
                        Code::Waiting => "authorization_pending",
                        Code::Approved if !w.placed => "authorization_pending",
                        Code::Approved => {
                            w.code = Code::Forgotten;
                            "approved"
                        }
                        Code::Denied => {
                            w.code = Code::Forgotten;
                            "access_denied"
                        }
                        Code::Forgotten => "expired_token",
                    };
                    return Some(Self::send(w, Message::Said(said)));
                }
                Message::Admit => {
                    let placed = w.placed;
                    return Some(Self::send(w, Message::Admitted(placed)));
                }
                // The device hears an answer while it waits for one; one that comes after it moved on is dropped.
                Message::Said(said) => {
                    if let Device::Showing(interval) = w.device {
                        let given = said == "approved";
                        let response = if given { json!({}) } else { json!({"error": said}) };
                        w.device = match heard(interval, Some((given, &response))) {
                            Heard::Again(next) => Device::Showing(next),
                            Heard::Answered(_) => Device::Opening,
                        };
                    }
                }
                Message::Admitted(placed) => {
                    if w.device == Device::Opening {
                        w.device = if placed { Device::In } else { Device::NewCode };
                    }
                }
            },
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a device is in only once it's its person's", |_, w: &World| w.device != Device::In || w.placed),
            Property::always("a device its person approved never shows a new code", |_, w: &World| !(w.device == Device::NewCode && w.placed)),
            Property::sometimes("a device gets in", |_, w: &World| w.device == Device::In),
            Property::sometimes("a denied device shows a new code", |_, w: &World| w.device == Device::NewCode),
        ]
    }
}

#[test]
fn every_interleaving_the_network_gives() {
    let checked = Poll { placed_with_approval: true }.checker().spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}

/// Why the edge places the device as it approves its code: placed after, by a request that stalls until the code ends,
/// the device is told its code ended, hears it's nobody's, and shows a new code while it's in.
#[test]
fn placed_after_approval() {
    let checked = Poll { placed_with_approval: false }.checker().spawn_bfs().join();
    let path = checked.discovery("a device its person approved never shows a new code").expect("the edge's assumption matters");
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
