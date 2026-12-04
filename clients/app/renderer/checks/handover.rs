//! A window's handover to its app's new version's page (`platform::handover`), checked with Stateright in every
//! interleaving of what its pages ask and are answered, what its person does and the time. The app's host is the
//! environment: it answers what a page asked whenever it likes, in any order, and a deploy may give a newer version
//! still while one starts. What the window does with each is its real code (`whose`, `swaps`), run as `Windows` runs it
//! after each thing that happens: an answer, input, or a turn of its loop.
//!
//! `Old` is the window as it was before 4 Dec (the new page took the old one's place at once, its frame held while
//! the new one started, and what the old one asked was forgotten), which breaks the first two invariants below.
//!
//! `cargo test -p renderer --features fake --test handover -- --nocapture`.

#[path = "../src/platform/handover.rs"]
mod handover;

use handover::{SHOWN_WITHIN, Whose, swaps, whose};
use stateright::{Checker, Model, Property};
use std::time::Duration;

/// The bounds: new versions deployed, asks made, steps of time, and times the person starts doing something.
const DEPLOYS: u8 = 2;
const ASKS: u8 = 4;
const STEPS: u8 = 3;
const INPUTS: u8 = 2;

/// A page, by its number: whether it has heard back from what it first asked.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Page {
    number: u8,
    heard_back: bool,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    shown: Page,
    /// The new version's page starting beside it, and how long it's waited.
    incoming: Option<(Page, Duration)>,
    next: u8,
    deploys: u8,
    /// What's been asked and not yet answered, by the number of the page that asked.
    asked: Vec<u8>,
    asks: u8,
    steps: u8,
    inputs: u8,
    in_use: bool,
    /// An answer reached a page that didn't ask it.
    misdelivered: bool,
    /// What the page shown asked was lost while it still showed: it waits for good, frozen.
    lost: bool,
    /// A page took the window's place before it was ready: still starting, short of `SHOWN_WITHIN`.
    unready: bool,
    /// The window showed a version older than one it had shown.
    older: bool,
    /// A page took the window's place while the person was doing something on the one before.
    under_input: bool,
    swapped: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Action {
    Deploy,
    Ask(u8),
    Answer(usize),
    Wait,
    Input,
    InputEnds,
}

struct Window {
    /// The window as it was: the new page shows at once.
    old: bool,
}

impl Window {
    /// After anything happens, the window looks whether its new page takes the place of the one shown (`Windows::swap`).
    fn swap(&self, w: &mut World) {
        let Some((page, waited)) = w.incoming.clone() else { return };
        if !self.old && !swaps(!page.heard_back, waited, w.in_use) {
            return;
        }
        w.unready |= !page.heard_back && waited < SHOWN_WITHIN;
        w.older |= page.number < w.shown.number;
        w.under_input |= w.in_use;
        w.swapped = true;
        w.shown = page;
        w.incoming = None;
    }
}

impl Model for Window {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            shown: Page { number: 0, heard_back: true },
            incoming: None,
            next: 1,
            deploys: 0,
            asked: Vec::new(),
            asks: 0,
            steps: 0,
            inputs: 0,
            in_use: false,
            misdelivered: false,
            lost: false,
            unready: false,
            older: false,
            under_input: false,
            swapped: false,
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.deploys < DEPLOYS {
            actions.push(Action::Deploy);
        }
        if w.asks < ASKS {
            actions.push(Action::Ask(w.shown.number));
            if let Some((page, _)) = &w.incoming {
                actions.push(Action::Ask(page.number));
            }
        }
        actions.extend((0..w.asked.len()).map(Action::Answer));
        if w.steps < STEPS {
            actions.push(Action::Wait);
        }
        if !w.in_use && w.inputs < INPUTS {
            actions.push(Action::Input);
        }
        if w.in_use {
            actions.push(Action::InputEnds);
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        match action {
            // A new version starts beside the page shown, in place of any that was starting. The old window showed it at
            // once, and forgot what the page before had asked.
            Action::Deploy => {
                w.deploys += 1;
                let page = Page { number: w.next, heard_back: false };
                w.next += 1;
                w.asked.push(page.number);
                w.asks += 1;
                if self.old {
                    let shown = w.shown.number;
                    w.lost |= w.asked.contains(&shown);
                    w.asked.retain(|asked| *asked != shown);
                }
                w.incoming = Some((page, Duration::ZERO));
            }
            Action::Ask(number) => {
                w.asked.push(number);
                w.asks += 1;
            }
            Action::Answer(at) => {
                let number = w.asked.remove(at);
                let incoming = w.incoming.as_ref().is_some_and(|(page, _)| page.number == number);
                match whose(w.shown.number == number, incoming) {
                    Whose::Shown => w.misdelivered |= w.shown.number != number,
                    Whose::Incoming => {
                        let (page, _) = w.incoming.as_mut().expect("it's there");
                        w.misdelivered |= page.number != number;
                        page.heard_back = true;
                    }
                    // Its page is gone: it's dropped, which is right only where no page that's still there asked it.
                    Whose::Gone => w.misdelivered |= w.shown.number == number || incoming,
                }
            }
            Action::Wait => {
                w.steps += 1;
                if let Some((_, waited)) = &mut w.incoming {
                    *waited += SHOWN_WITHIN / 2;
                }
            }
            Action::Input => {
                w.inputs += 1;
                w.in_use = true;
            }
            Action::InputEnds => w.in_use = false,
        }
        self.swap(&mut w);
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("an answer reaches only the page that asked it", |_, w: &World| !w.misdelivered),
            Property::always("the page shown is answered until another takes its place: it never freezes", |_, w: &World| !w.lost),
            Property::always("a new page shows once it's ready, or has waited as long as a window's snapshot", |_, w: &World| !w.unready),
            Property::always("no version older than one shown shows again", |_, w: &World| !w.older),
            Property::always("nothing the person is doing is lost to a new page", |_, w: &World| !w.under_input),
            Property::sometimes("a new version shows", |_, w: &World| w.swapped),
        ]
    }
}

fn check(old: bool) -> Vec<&'static str> {
    let checker = Window { old }.checker().spawn_bfs().join();
    println!("{}: {} states", if old { "old" } else { "new" }, checker.unique_state_count());
    checker.assert_any_discovery("a new version shows");
    let mut broken: Vec<&'static str> = Window { old }.properties().iter().filter(|property| property.expectation == stateright::Expectation::Always).map(|property| property.name).filter(|name| checker.discovery(name).is_some()).collect();
    broken.sort_unstable();
    broken
}

#[test]
fn handover() {
    assert_eq!(check(false), Vec::<&str>::new());
}

#[test]
fn old_breaks_it() {
    let broken = check(true);
    println!("old breaks: {broken:?}");
    assert!(broken.contains(&"the page shown is answered until another takes its place: it never freezes"));
    assert!(broken.contains(&"a new page shows once it's ready, or has waited as long as a window's snapshot"));
}
