//! A server taking a build over beside the one running (`update::go`), checked with Stateright in every interleaving
//! its two builds and their callers could give it. What the program does is its real step function
//! (`record::takeover`); the builds are the environment's: the new one may load or fail at any moment, even once it's
//! answering, the one running takes calls until it's told to stop and then answers what it took, in its own time, and
//! callers ask whenever they like, of whichever build answers by the server's key (the network's edge holds a call
//! while neither does, `origin.ts`).
//!
//! Invariants: the two never answer by the server's key at once, so nothing it holds (its leases, its endpoint, its
//! services) has two holders; the one running stops only once it has answered every call it took, so none is lost; a
//! new build is killed only before it took a call; and one that didn't get as far as standby leaves the one running as
//! it was. Liveness: taking over ends, kept, stayed or gone back.
//!
//! The network's relay, which the program runs for its server (`relay::Relays`, its step function `record::relay`):
//! the build running had it run there, and the new one has it run there too, or runs it itself (a build from before
//! `relay::RELAYS`, as going back to one does). The network never has two relays, and where both builds have the
//! program run it, it runs throughout, so no device connected to it is dropped, whatever the takeover comes to.
//!
//! `cargo test -p cli --test takeover`.
#[path = "../src/serving/record.rs"]
#[allow(dead_code)]
mod record;

use record::{Do, Happened, RelayHeard, Takeover, relay, takeover};
use stateright::{Checker, Model, Property};

/// The build that was running.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
enum Old {
    /// Takes calls by the server's key.
    Running,
    /// Told to stop: answers what it took, and takes nothing new.
    Draining,
    Stopped,
}

/// The new build.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
enum New {
    Loading,
    Standby,
    /// Took over: takes calls by the server's key.
    Answering,
    /// Stopped by itself, or killed.
    Dead,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    at: Takeover,
    /// What the program has heard and not yet stepped on.
    heard: Option<Happened>,
    old: Old,
    new: New,
    /// Calls each build took and hasn't answered.
    old_calls: u8,
    new_calls: u8,
    /// Calls the new build took, ever.
    new_took: bool,
    /// Whether the new build was ever told to take over while it was on standby.
    took_over: bool,
    /// Calls lost: taken by a build that stopped before it answered them, other than by failing by itself.
    lost: u8,
    /// A build was killed with calls it took.
    killed_with_calls: bool,
    calls: u8,
    /// Whether the new build runs the relay itself, as one from before `RELAYS` does.
    new_runs_relay_itself: bool,
    /// Whether the program runs the network's relay, and whether the new build runs one in its own runtime.
    relay: bool,
    new_relay: bool,
    /// The program's relay stopped.
    relay_stopped: bool,
}

#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
enum Action {
    /// The new build loads what it runs, and says it's on standby.
    Load,
    /// The new build stops by itself.
    Fail,
    /// A caller asks the server, by its key.
    Call,
    /// A build answers one call it took.
    AnswerOld,
    AnswerNew,
    /// The build that was told to stop has answered all it took, and stops.
    OldStops,
    /// The program steps on what it heard (`takeover`), and does what that says.
    Step,
    /// The new build, answering, says to run the relay, as the edge names it (`Said::Relay`), or starts its own.
    NewRelays,
}

const CALLS: u8 = 3;

struct Taking;

impl Model for Taking {
    type State = World;
    type Action = Action;

    fn init_states(&self) -> Vec<World> {
        [false, true].into_iter().map(|new_runs_relay_itself| World {
            at: Takeover::Standby,
            heard: None,
            old: Old::Running,
            new: New::Loading,
            old_calls: 0,
            new_calls: 0,
            new_took: false,
            took_over: false,
            lost: 0,
            killed_with_calls: false,
            calls: 0,
            new_runs_relay_itself,
            // The new build is started (`Launch::start`), with the program running the relay for the one running.
            relay: relay(true, RelayHeard::Starting { runs_it_itself: new_runs_relay_itself }),
            new_relay: false,
            relay_stopped: new_runs_relay_itself,
        }).collect()
    }

    fn actions(&self, w: &World, actions: &mut Vec<Action>) {
        if w.new == New::Loading {
            actions.push(Action::Load);
        }
        if w.new != New::Dead {
            actions.push(Action::Fail);
        }
        if w.calls < CALLS {
            actions.push(Action::Call);
        }
        if w.old_calls > 0 && w.old != Old::Stopped {
            actions.push(Action::AnswerOld);
        }
        if w.new_calls > 0 && w.new == New::Answering {
            actions.push(Action::AnswerNew);
        }
        if w.old == Old::Draining && w.old_calls == 0 {
            actions.push(Action::OldStops);
        }
        if w.heard.is_some() {
            actions.push(Action::Step);
        }
        if w.new == New::Answering && !(w.new_relay || w.relay) {
            actions.push(Action::NewRelays);
        }
    }

    fn next_state(&self, w: &World, action: Action) -> Option<World> {
        let mut w = w.clone();
        // What the program waits for where it is (`update::go`): the new build on standby, the old one stopped, or the
        // new one running; and a new build that stopped, where it waits on it.
        let hear = |w: &mut World, happened: Happened| {
            if w.heard.is_none() && !matches!(w.at, Takeover::Took | Takeover::Stayed | Takeover::WentBack) {
                w.heard = Some(happened);
            }
        };
        match action {
            Action::Load => {
                w.new = New::Standby;
                if w.at == Takeover::Standby {
                    hear(&mut w, Happened::Standby);
                }
            }
            Action::Fail => {
                w.lost += w.new_calls;
                w.new_calls = 0;
                w.new = New::Dead;
                // Heard where the program waits on it: not while the old one stops, which it waits on then.
                if matches!(w.at, Takeover::Standby | Takeover::TakingOver) {
                    hear(&mut w, Happened::Failed);
                }
            }
            Action::Call => {
                w.calls += 1;
                match (w.old, w.new) {
                    (Old::Running, _) => w.old_calls += 1,
                    (_, New::Answering) => {
                        w.new_calls += 1;
                        w.new_took = true;
                    }
                    // Neither answers by the key: the edge holds it until one does, which this leaves out.
                    _ => w.calls -= 1,
                }
            }
            Action::AnswerOld => w.old_calls -= 1,
            Action::AnswerNew => w.new_calls -= 1,
            Action::OldStops => {
                w.old = Old::Stopped;
                if w.at == Takeover::Stopping {
                    hear(&mut w, Happened::Stopped);
                }
            }
            Action::NewRelays => match w.new_runs_relay_itself {
                true => w.new_relay = true,
                false => w.relay = relay(w.relay, RelayHeard::Said(true)),
            },
            Action::Step => {
                let happened = w.heard.take()?;
                let done;
                (w.at, done) = takeover(w.at, happened);
                match done {
                    Do::Stop => w.old = Old::Draining,
                    Do::TakeOver => match w.new {
                        New::Standby => {
                            w.new = New::Answering;
                            w.took_over = true;
                            hear(&mut w, Happened::Running);
                        }
                        // It stopped meanwhile: telling it is heard as its failing.
                        _ => hear(&mut w, Happened::Failed),
                    },
                    Do::Kill => {
                        w.killed_with_calls |= w.new_calls > 0;
                        w.lost += w.new_calls;
                        w.new_calls = 0;
                        w.new = New::Dead;
                    }
                    Do::Nothing => {}
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("the two never answer by the server's key at once", |_, w: &World| {
                !(w.new == New::Answering && w.old != Old::Stopped)
            }),
            Property::always("the one running stops only once it has answered what it took", |_, w: &World| {
                w.old != Old::Stopped || w.old_calls == 0
            }),
            Property::always("a new build is killed only before it took a call", |_, w: &World| !w.killed_with_calls),
            Property::always("one that didn't get to standby leaves the one running as it was", |_, w: &World| {
                w.at != Takeover::Stayed || w.old == Old::Running
            }),
            Property::always("what's kept is a new build that took over", |_, w: &World| {
                w.at != Takeover::Took || w.took_over
            }),
            Property::eventually("taking over ends", |_, w: &World| {
                matches!(w.at, Takeover::Took | Takeover::Stayed | Takeover::WentBack)
            }),
            Property::always("the network never has two relays", |_, w: &World| !(w.relay && w.new_relay)),
            Property::always("where both builds have the program run the relay, it runs throughout", |_, w: &World| {
                w.new_runs_relay_itself || (w.relay && !w.relay_stopped)
            }),
            Property::sometimes("it can take over", |_, w: &World| w.at == Takeover::Took),
            Property::sometimes("it can stay", |_, w: &World| w.at == Takeover::Stayed),
            Property::sometimes("it can go back", |_, w: &World| w.at == Takeover::WentBack),
            Property::sometimes("calls answered by both", |_, w: &World| w.at == Takeover::Took && w.new_took),
        ]
    }
}

#[test]
fn takeover_holds() {
    let checker = Taking.checker().spawn_bfs().join();
    checker.assert_properties();
    println!("{} states", checker.unique_state_count());
}
