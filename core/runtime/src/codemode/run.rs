//! A run of one code mode script as plain functions: `step` is given what the host heard and says what to do. The host
//! (`serve/execute.rs`) owns each call the script made as a task it can abort, so a run that stops aborts them all, and
//! they end as events here, each once, before it is stopped: nothing it started outlives it. Checked in every order the
//! events may come in (`checks/code_mode.rs`).
//!
//!     running ─script done / failed / cancelled─► stopping (runner stopped, calls aborted) ─► stopped
//!
//! A run is cancelled by `notifications/cancelled`, or `tasks/cancel` where it's a task. Its caller going away is its
//! future being dropped, which drops its calls with it.
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum How {
    Finished,
    Cancelled,
    Unanswered,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum State {
    Running,
    /// Waiting for each call it started to end, with the script's end to give.
    Stopping(bool, String),
    Stopped,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Run {
    pub state: State,
    /// The calls the script made that haven't ended, by its id for them, with the tool's name.
    pub calls: BTreeMap<u64, String>,
    /// Those that have, in the order they ended.
    pub ended: Vec<(String, How)>,
}

/// What the host heard.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The script's call, `{ call, name, input }` as run.js says it.
    Call(String),
    /// The script ended with its answer, or failed (`Exit`).
    Done(bool, String),
    Exit(String),
    /// A call's answer, which may come as it's aborted; one aborted first is `Aborted`, one whose task crashed `Crashed`.
    Answered(u64, Value),
    Aborted(u64),
    Crashed(u64, String),
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// Run the call `name` with `input`, and say what happens to it as the call `id`.
    Start(u64, String, Value),
    /// Give the script a call's answer, as run.js's `reply` takes it.
    Reply(Value),
    StopRunner,
    AbortCalls,
    /// The run is stopped, and this is what it gives: whether it went well, and the text.
    Return(bool, String),
}

impl Run {
    pub fn new() -> Self {
        Self { state: State::Running, calls: BTreeMap::new(), ended: vec![] }
    }

    pub fn step(&mut self, event: Event) -> Vec<Action> {
        let mut actions = vec![];
        let running = self.state == State::Running;
        match event {
            Event::Call(line) if running => {
                let request: Value = serde_json::from_str(&line).unwrap_or_default();
                match (request["call"].as_u64(), request["name"].as_str()) {
                    (Some(id), Some(name)) => {
                        self.calls.insert(id, name.to_string());
                        let input = if request["input"].is_null() { Value::Object(Default::default()) } else { request["input"].clone() };
                        actions.push(Action::Start(id, name.to_string(), input));
                    }
                    _ => self.stopping(false, "The script asked for a call that isn't one.".into(), &mut actions),
                }
            }
            Event::Done(ok, text) if running => self.stopping(ok, text, &mut actions),
            Event::Exit(why) if running => self.stopping(false, format!("The script stopped without an answer: {why}"), &mut actions),
            Event::Cancelled if running => self.stopping(false, "It was cancelled.".into(), &mut actions),
            // What it says or is told once it's stopping, which nothing hears now.
            Event::Call(_) | Event::Done(..) | Event::Exit(_) | Event::Cancelled => {}
            Event::Answered(id, mut answer) => {
                if running {
                    answer["reply"] = id.into();
                    actions.push(Action::Reply(answer));
                }
                self.ended(id, How::Finished);
            }
            // One aborted ended at its abort, however far it had got.
            Event::Aborted(id) => self.ended(id, How::Cancelled),
            // A call whose task crashed, as one does where its app's code does: the script's call throws why, and the run
            // goes on.
            Event::Crashed(id, why) => {
                if running {
                    actions.push(Action::Reply(serde_json::json!({ "error": format!("It ended without an answer: {why}"), "reply": id })));
                }
                self.ended(id, How::Unanswered);
            }
        }
        if let State::Stopping(ok, text) = &self.state
            && self.calls.is_empty()
        {
            let (ok, text) = (*ok, format!("{text}{}", said(&self.ended)));
            self.state = State::Stopped;
            actions.push(Action::Return(ok, text));
        }
        actions
    }

    fn stopping(&mut self, ok: bool, text: String, actions: &mut Vec<Action>) {
        self.state = State::Stopping(ok, text);
        actions.push(Action::StopRunner);
        actions.push(Action::AbortCalls);
    }

    fn ended(&mut self, id: u64, how: How) {
        if let Some(name) = self.calls.remove(&id) {
            self.ended.push((name, how));
        }
    }
}

impl Default for Run {
    fn default() -> Self {
        Self::new()
    }
}

/// Which of its calls finished and which were cancelled, each tool once, with how many times where that's more than once.
fn said(ended: &[(String, How)]) -> String {
    if ended.is_empty() {
        return String::new();
    }
    let names = |how: How| {
        let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
        for (name, _) in ended.iter().filter(|(_, h)| *h == how) {
            *counts.entry(name).or_default() += 1;
        }
        if counts.is_empty() {
            return "none".to_string();
        }
        counts.iter().map(|(name, n)| if *n == 1 { name.to_string() } else { format!("{name} ×{n}") }).collect::<Vec<_>>().join(", ")
    };
    let unanswered = if ended.iter().any(|(_, h)| *h == How::Unanswered) {
        format!(" Ended without answering, so they may or may not have been done: {}.", names(How::Unanswered))
    } else {
        String::new()
    };
    format!("\n\nCalls finished: {}. Cancelled, as the script stopped first: {}.{unanswered}", names(How::Finished), names(How::Cancelled))
}
