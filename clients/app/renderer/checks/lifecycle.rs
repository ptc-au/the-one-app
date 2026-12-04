//! A page's lifecycle (`renderer::lifecycle`), checked with Stateright in every interleaving of what happens to it: its
//! window shown and hidden, the keyboard coming and going, its device saying its person is away and back, the page
//! touched (by its person or an agent's inspector), a call starting and ending, time passing, its client sending it messages and its thread running what reached it. The device and the client are the
//! environment, bound only by its assumptions (`assumptions.rs`, `idle` and `hidden`). What the window does with each
//! is its real code: `Lifecycle::step` after each change, as `Screen::lifecycle` runs it, and what's sent the page goes
//! through `Held`, as `Thread` sends it, the page's thread running `freeze` and `resume` as they reach it.
//!
//! `cargo test -p renderer --features fake --test lifecycle -- --nocapture`.

#[path = "assumptions.rs"]
mod assumptions;
#[path = "../../../../tooling/explore/pure.rs"]
mod pure;

use std::collections::VecDeque;

use renderer::lifecycle::{AWAY, Do, FREEZE_AFTER, Held, Lifecycle, Now, State};
use stateright::{Checker, Model, Property};

/// The bounds: changes of each kind, messages sent, and steps of time, each half of `FREEZE_AFTER` and of `AWAY`.
const CHANGES: u8 = 2;
const MESSAGES: u8 = 3;
const STEPS: u8 = 3;

/// What reaches a page's thread, in order.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
enum Call {
    Message(u8),
    Freeze,
    Resume,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    seen: bool,
    focused: bool,
    idle: bool,
    touched: Option<u64>,
    awake: bool,
    at: u64,
    lifecycle: Lifecycle,
    held: Held<Call>,
    /// What's on its way to the page's thread, and what it's run of the messages, in order, and whether it's frozen.
    queue: VecDeque<Call>,
    ran: Vec<u8>,
    frozen: bool,
    /// What the page heard of its lifecycle, in order.
    heard: Vec<Call>,
    /// The page's timer fired, or a message ran, while it was frozen.
    ran_frozen: bool,
    sent: u8,
    changes: u8,
    steps: u8,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Action {
    Seen(bool),
    Focused(bool),
    Idle(bool),
    Touch,
    Awake(bool),
    Wait,
    Send,
    Run,
    Timer,
}

struct Page;

impl World {
    fn now(&self) -> Now {
        Now { at: self.at, seen: self.seen, focused: self.focused, idle: self.idle, touched: self.touched, awake: self.awake }
    }

    /// The window's turn after a change: its lifecycle stepped, and its page frozen or resumed, as `Screen::lifecycle`
    /// and `Thread::freeze`/`resume` do.
    fn turn(&mut self) {
        match self.lifecycle.step(self.now()) {
            Some(Do::Freeze) => {
                self.queue.push_back(Call::Freeze);
                self.held.freeze();
            }
            Some(Do::Resume) => {
                let held = self.held.resume();
                self.queue.push_back(Call::Resume);
                self.queue.extend(held);
            }
            None => {}
        }
    }
}

impl Model for Page {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        let mut world = World {
            seen: true,
            focused: true,
            idle: false,
            touched: None,
            awake: false,
            at: 0,
            lifecycle: Lifecycle::default(),
            held: Held::default(),
            queue: VecDeque::new(),
            ran: Vec::new(),
            frozen: false,
            heard: Vec::new(),
            ran_frozen: false,
            sent: 0,
            changes: 0,
            steps: 0,
        };
        world.turn();
        vec![world]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.changes < CHANGES * 4 {
            actions.extend([Action::Seen(!w.seen), Action::Focused(!w.focused), Action::Idle(!w.idle), Action::Touch, Action::Awake(!w.awake)]);
        }
        if w.steps < STEPS {
            actions.push(Action::Wait);
        }
        if w.sent < MESSAGES {
            actions.push(Action::Send);
        }
        if !w.queue.is_empty() {
            actions.push(Action::Run);
        }
        actions.push(Action::Timer);
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            Action::Seen(seen) => (w.seen, w.changes) = (seen, w.changes + 1),
            Action::Focused(focused) => (w.focused, w.changes) = (focused, w.changes + 1),
            Action::Idle(idle) => (w.idle, w.changes) = (idle, w.changes + 1),
            Action::Touch => (w.touched, w.changes) = (Some(w.at), w.changes + 1),
            Action::Awake(awake) => (w.awake, w.changes) = (awake, w.changes + 1),
            // Time passes to whichever is first: when the window would step it (`due`), or half of `FREEZE_AFTER`.
            Action::Wait => (w.at, w.steps) = (w.lifecycle.due().filter(|due| *due > w.at).unwrap_or(u64::MAX).min(w.at + FREEZE_AFTER.min(AWAY) / 2), w.steps + 1),
            Action::Send => {
                let message = Call::Message(w.sent);
                w.sent += 1;
                if let Some(call) = w.held.send(message) {
                    w.queue.push_back(call);
                }
                return Some(w);
            }
            // The page's thread runs what reached it next, as its loop does.
            Action::Run => {
                match w.queue.pop_front()? {
                    Call::Message(n) => {
                        w.ran_frozen |= w.frozen;
                        w.ran.push(n);
                    }
                    call @ Call::Freeze => (w.frozen, _) = (true, w.heard.push(call)),
                    call @ Call::Resume => (w.frozen, _) = (false, w.heard.push(call)),
                }
                return Some(w);
            }
            // Its timer fires, as its thread fires them while it isn't frozen.
            Action::Timer => {
                return (!w.frozen).then_some(w);
            }
        }
        w.turn();
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a page in a call is never frozen", |_, w: &World| !(w.awake && w.lifecycle.state == State::Frozen)),
            Property::always("a page seen by its person, who's here, is never frozen", |_, w: &World| !(w.seen && !w.now().away() && w.lifecycle.state == State::Frozen)),
            Property::always("a page touched in the last AWAY is never frozen while it's seen", |_, w: &World| {
                !(w.seen && w.touched.is_some_and(|touched| w.at - touched < AWAY) && w.lifecycle.state == State::Frozen)
            }),
            Property::always("a page whose person is away is frozen, unless it's in a call", |_, w: &World| !(w.now().away() && !w.awake) || w.lifecycle.state == State::Frozen),
            Property::always("a page hidden for FREEZE_AFTER is frozen, unless it's in a call", |_, w: &World| {
                w.awake || w.seen || w.lifecycle.due().is_none_or(|due| due > w.at) || w.lifecycle.state == State::Frozen
            }),
            Property::always("a frozen page runs nothing", |_, w: &World| !w.ran_frozen),
            Property::always("it hears freeze and resume in turn, starting with freeze", |_, w: &World| {
                w.heard.iter().enumerate().all(|(i, call)| *call == if i % 2 == 0 { Call::Freeze } else { Call::Resume })
            }),
            Property::always("what's sent it runs in order, none twice", |_, w: &World| w.ran.windows(2).all(|pair| pair[0] < pair[1])),
            Property::always("once resumed and caught up, it's run all it was sent", |_, w: &World| {
                w.lifecycle.state == State::Frozen || !w.queue.is_empty() || w.ran.len() == w.sent as usize
            }),
            Property::sometimes("it's frozen and resumed", |_, w: &World| w.heard.len() >= 2),
            Property::sometimes("a message waits for it to resume", |_, w: &World| !w.held.held.is_empty()),
        ]
    }
}

#[test]
fn lifecycle() {
    for assumption in assumptions::ASSUMPTIONS {
        assert!(assumption.doc.starts_with("https://"), "{} says where it's stated", assumption.id);
    }
    let checked = Page.checker().threads(1).spawn_bfs().join();
    checked.assert_properties();
    println!("{} states", checked.unique_state_count());
}

/// Its step functions (`// @pure`) do no I/O themselves.
#[test]
fn lifecycle_is_pure() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    assert!(found.is_empty(), "{found:#?}");
}
