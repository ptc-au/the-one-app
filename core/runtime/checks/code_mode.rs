//! A code mode script's run (`src/codemode/run.rs`), checked with Stateright in every order what it hears may come in.
//! `Run::step` is the real code; `serve/execute.rs` is the environment, bound only by what it does with each action:
//!
//! - the runner says its script's calls in the order it made them, then how it ended, and what it said before it was stopped
//!   may still be heard after (it's in the channel);
//! - a call it was told to start answers, or its code panics, at any time, once; after `AbortCalls` it may instead end as
//!   aborted, but one that had answered before its abort took effect still gives its answer;
//! - whoever asked may cancel the run at any time, once. (Its going away is the future being dropped, with nothing left to
//!   hear.)
//!
//! What must hold: it ends, however they come; it answers each of the script's calls at most once, and only while it runs;
//! it doesn't end while a call it started is still working, and it ends each once; it never starts a call after it stopped.
//! `cargo test -p runtime --test code_mode`.
use runtime::codemode::run::{Action, Event, Run, State};
use serde_json::json;
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Script {
    Call(u64),
    Done,
    Exit,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    run: Run,
    /// What the runner has still to say.
    runner: Vec<Script>,
    /// Calls started and not yet ended, and whether each had its abort asked.
    working: BTreeMap<u64, bool>,
    aborting: bool,
    /// Calls that ended, and how many times the script's call was answered.
    ended: BTreeSet<u64>,
    replies: BTreeMap<u64, u32>,
    started: u64,
    cancelled: bool,
    returned: Option<(bool, String)>,
    wrong: Option<String>,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Act {
    Runner,
    Answer(u64),
    Crash(u64),
    Abort(u64),
    Cancel,
}

struct Runs {
    calls: u64,
    ending: Script,
}

impl World {
    fn hear(&mut self, event: Event) {
        if self.returned.is_some() {
            self.wrong.get_or_insert("it heard something after it returned".into());
            return;
        }
        let was = self.run.state.clone();
        for action in self.run.step(event) {
            match action {
                Action::Start(id, ..) => {
                    if was != State::Running {
                        self.wrong.get_or_insert(format!("it started call {id} after it stopped"));
                    }
                    self.working.insert(id, false);
                    self.started += 1;
                }
                Action::Reply(answer) => {
                    let id = answer["reply"].as_u64().unwrap_or_default();
                    *self.replies.entry(id).or_default() += 1;
                    if self.run.state != State::Running {
                        self.wrong.get_or_insert(format!("it answered call {id} while stopping"));
                    }
                }
                Action::StopRunner => {}
                Action::AbortCalls => self.aborting = true,
                Action::Return(ok, text) => {
                    if !self.working.is_empty() {
                        self.wrong.get_or_insert(format!("it returned while {:?} still worked", self.working));
                    }
                    if self.run.ended.len() as u64 != self.started {
                        self.wrong.get_or_insert(format!("it ended {} of the {} calls it started", self.run.ended.len(), self.started));
                    }
                    self.returned = Some((ok, text));
                }
            }
        }
    }

    fn end(&mut self, id: u64) {
        self.working.remove(&id);
        self.ended.insert(id);
    }
}

impl Model for Runs {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        let mut runner: Vec<Script> = (1..=self.calls).map(Script::Call).collect();
        runner.push(self.ending.clone());
        vec![World {
            run: Run::new(),
            runner,
            working: BTreeMap::new(),
            aborting: false,
            ended: BTreeSet::new(),
            replies: BTreeMap::new(),
            started: 0,
            cancelled: false,
            returned: None,
            wrong: None,
        }]
    }

    fn actions(&self, w: &World, out: &mut Vec<Act>) {
        if w.wrong.is_some() || w.returned.is_some() {
            return;
        }
        if !w.runner.is_empty() {
            out.push(Act::Runner);
        }
        for (&id, &asked) in &w.working {
            out.push(Act::Answer(id));
            out.push(Act::Crash(id));
            if w.aborting && !asked {
                out.push(Act::Abort(id));
            }
        }
        if !w.cancelled {
            out.push(Act::Cancel);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Runner => {
                let line = |id: u64| json!({ "call": id, "name": format!("tool{id}"), "input": {} }).to_string();
                let said = match w.runner.remove(0) {
                    Script::Call(id) => Event::Call(line(id)),
                    Script::Done => Event::Done(true, "42".into()),
                    Script::Exit => Event::Exit("out of memory".into()),
                };
                w.hear(said);
            }
            Act::Answer(id) => {
                w.end(id);
                w.hear(Event::Answered(id, json!({ "ok": 1 })));
            }
            Act::Crash(id) => {
                w.end(id);
                w.hear(Event::Crashed(id, "panicked".into()));
            }
            Act::Abort(id) => {
                w.end(id);
                w.hear(Event::Aborted(id));
            }
            Act::Cancel => {
                w.cancelled = true;
                w.hear(Event::Cancelled);
            }
        }
        // An abort asked for covers every call that was working then, and each later one the host never started.
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("nothing it relies on broke", |_, w: &World| w.wrong.is_none()),
            Property::always("each call of the script is answered at most once", |_, w: &World| w.replies.values().all(|&n| n <= 1)),
            // Whatever order they come in, it returns: no state it can't leave.
            Property::always("it isn't stuck", |m, w: &World| {
                if w.returned.is_some() || w.wrong.is_some() {
                    return true;
                }
                let mut out = vec![];
                m.actions(w, &mut out);
                !out.is_empty()
            }),
            Property::eventually("it returns", |_, w: &World| w.returned.is_some()),
        ]
    }
}

#[test]
fn a_run_ends_whatever_order_it_hears() {
    for calls in 0..=2 {
        for ending in [Script::Done, Script::Exit] {
            let checker = Runs { calls, ending: ending.clone() }.checker().spawn_dfs().join();
            checker.assert_properties();
            println!("ok     {calls} call(s) then {ending:?}: {} states", checker.unique_state_count());
        }
    }
}
