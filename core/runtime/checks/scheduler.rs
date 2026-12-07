//! A thread's calls and actors, checked with Stateright in every interleaving the engine allows: calls and messages to
//! an actor arriving, tasks starting, asking for a binding, its answer coming back (even after the task was killed),
//! tasks settling, cut off for running too long or killed wherever they are (as a call is when whoever asked goes away,
//! its HTTP request or iroh stream dropped), a new version of the app's code loaded mid-call, and the isolate made
//! again after running out of heap. What decides is the real `Scheduler::step`; the
//! engine is the environment, bound only by what our engine (`src/engine.rs`) does:
//!
//! - it starts a task only when the scheduler says `Start`, and hands a binding's answer to JS only on `Resume`;
//! - a task's JavaScript asks for a binding, settles, or is cut off only while it runs (started or resumed, not
//!   waiting);
//! - an aborted binding's answer may still come back to the scheduler (one that finished as it was aborted);
//! - a task may wait on a host op (WebCrypto, a Blob's bytes), which the scheduler doesn't see, and whose result the
//!   engine hands to it alone, in a turn of its own (`Engine::settle_ops`); a cut-off stops the task whose turn it was
//!   and no other, as no other's JavaScript was queued in that turn.
//!
//! `cargo test -p runtime --test scheduler`.
use runtime::scheduler::{Action, Binding, Code, Event, Scheduler, Task, Why};
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

const APP: u32 = 0;
const ACTOR: u64 = 1;
/// Tasks 1 and 2 are calls; 3 and 4 are messages to the actor, sent in that order.
const TASKS: [Task; 4] = [1, 2, 3, 4];
const KILLS: u8 = 1;
const OVERRUNS: u8 = 1;

fn is_message(task: Task) -> bool {
    task >= 3
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum Js {
    /// Its JavaScript runs: started, or resumed with a binding's answer.
    Running,
    Waiting(Binding),
    /// Waiting on a host op's result.
    Op,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    sched: Scheduler,
    sent: BTreeSet<Task>,
    /// Each started task's JavaScript, and the code it started on.
    js: BTreeMap<Task, (Js, Code)>,
    /// Tasks that asked their one binding, and their one op.
    asked: BTreeSet<Task>,
    oped: BTreeSet<Task>,
    /// The tasks answered as stopped in the step now.
    stopped: Vec<Task>,
    /// Tasks waiting on an op as another was cut off, and whether one of them then finished.
    beside_cut: BTreeSet<Task>,
    outlived_cut: bool,
    /// Bindings working, and whose; aborted ones whose answer may still come back.
    working: BTreeMap<Binding, Task>,
    aborted: BTreeSet<Binding>,
    answered: BTreeMap<Task, u8>,
    killed_waiting: bool,
    /// The actor's instance, as the code it was made from.
    instance: Option<Code>,
    /// The code each actor message ran on, in the order they started.
    messages: Vec<(Task, Code)>,
    /// A message answered while another to the same actor waited on a binding.
    answered_beside: bool,
    /// Calls that finished on code that was no longer the newest.
    finished_old: bool,
    /// A queued (unstarted) task survived an isolate restart.
    survived_restart: bool,
    dropped: BTreeSet<Code>,
    kills: u8,
    overruns: u8,
    loads: u8,
    restarts: u8,
    wrong: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    Send(Task),
    Next,
    Ask(Task),
    Answer(Binding),
    AwaitOp(Task),
    SettleOp(Task),
    Settle(Task),
    Overrun(Task),
    Kill(Task),
    Load,
    Restart,
}

struct Tasks;

impl World {
    fn wrong(&mut self, why: String) {
        self.wrong.get_or_insert(why);
    }

    fn apply(&mut self, actions: Vec<Action>) {
        // A message stopped as it ran may leave its instance half-changed, or waiting on what never comes.
        let mut stopped_running = false;
        for a in actions {
            match a {
                Action::Construct { actor, code } => {
                    if self.js.keys().any(|&t| is_message(t)) {
                        self.wrong(format!("actor {actor} made again mid-message"));
                    }
                    self.instance = Some(code);
                }
                Action::Start { task, code } => {
                    if self.answered.contains_key(&task) {
                        self.wrong(format!("{task} started after it was answered"));
                    }
                    if self.sched.current[&APP] != code || self.dropped.contains(&code) {
                        self.wrong(format!("{task} started on {code}, not its app's newest"));
                    }
                    if is_message(task) {
                        if self.instance != Some(code) {
                            self.wrong(format!("{task} started on {code} with an instance of {:?}", self.instance));
                        }
                        if self.messages.last().is_some_and(|(t, _)| *t > task) {
                            self.wrong(format!("{task} started after a later message"));
                        }
                        self.messages.push((task, code));
                    }
                    self.js.insert(task, (Js::Running, code));
                }
                Action::Wait { task, binding } => {
                    if !matches!(self.js.get(&task), Some((Js::Running, _))) {
                        self.wrong(format!("{task} given a binding while not running"));
                    }
                    self.working.insert(binding, task);
                    let code = self.js[&task].1;
                    self.js.insert(task, (Js::Waiting(binding), code));
                }
                Action::Refuse { task } => {
                    if !self.answered.contains_key(&task) {
                        self.wrong(format!("{task} refused a binding while alive"));
                    }
                }
                Action::Resume { task, binding } => {
                    if self.answered.contains_key(&task) || self.aborted.contains(&binding) {
                        self.wrong(format!("{task} handed binding {binding}'s answer after it ended"));
                    }
                    let Some((Js::Waiting(b), code)) = self.js.get(&task).cloned() else {
                        self.wrong(format!("{task} resumed while not waiting"));
                        continue;
                    };
                    if b != binding {
                        self.wrong(format!("{task} resumed with {binding}, waiting on {b}"));
                    }
                    self.js.insert(task, (Js::Running, code));
                }
                Action::Abort { binding } => {
                    if self.working.remove(&binding).is_none() {
                        self.wrong(format!("binding {binding} aborted while not working"));
                    }
                    self.aborted.insert(binding);
                }
                Action::Answer { task, killed } => {
                    if killed.is_some() {
                        self.stopped.push(task);
                    } else if self.beside_cut.contains(&task) {
                        self.outlived_cut = true;
                    }
                    let n = self.answered.entry(task).or_default();
                    *n += 1;
                    if *n > 1 {
                        self.wrong(format!("{task} answered twice"));
                    }
                    if is_message(task)
                        && killed.is_none()
                        && self.js.iter().any(|(&t, (js, _))| t != task && is_message(t) && matches!(js, Js::Waiting(_)))
                    {
                        self.answered_beside = true;
                    }
                    stopped_running |= killed.is_some() && is_message(task) && self.js.contains_key(&task);
                    if let Some((_, code)) = self.js.remove(&task)
                        && killed.is_none()
                        && self.sched.current[&APP] != code
                    {
                        self.finished_old = true;
                    }
                    if self.working.values().any(|&t| t == task) {
                        self.wrong(format!("{task} answered with a binding still working for it"));
                    }
                }
                Action::Evict { .. } => {
                    if self.instance.is_none() {
                        self.wrong("an instance evicted that wasn't there".into());
                    }
                    self.instance = None;
                }
                Action::Drop { code } => {
                    let used = self.sched.current.values().any(|&c| c == code)
                        || self.js.values().any(|(_, c)| *c == code)
                        || self.instance == Some(code);
                    if used || !self.dropped.insert(code) {
                        self.wrong(format!("code {code} dropped while held, or twice"));
                    }
                }
            }
        }
        if self.js.keys().any(|&t| is_message(t)) && self.instance.is_none() {
            self.wrong("actor evicted mid-message".into());
        }
        if stopped_running && self.instance.is_some() {
            self.wrong("a message stopped as it ran left its instance".into());
        }
    }

    fn quiet(&self) -> bool {
        self.sent.len() == TASKS.len() && self.sched.queue.is_empty() && self.js.is_empty()
    }

    fn event(&mut self, e: Event) {
        let a = self.sched.step(e);
        self.apply(a);
    }
}

impl Model for Tasks {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        let mut w = World {
            sched: Scheduler::default(),
            sent: BTreeSet::new(),
            js: BTreeMap::new(),
            asked: BTreeSet::new(),
            oped: BTreeSet::new(),
            stopped: vec![],
            beside_cut: BTreeSet::new(),
            outlived_cut: false,
            working: BTreeMap::new(),
            aborted: BTreeSet::new(),
            answered: BTreeMap::new(),
            killed_waiting: false,
            instance: None,
            messages: vec![],
            answered_beside: false,
            finished_old: false,
            survived_restart: false,
            dropped: BTreeSet::new(),
            kills: 0,
            overruns: 0,
            loads: 0,
            restarts: 0,
            wrong: None,
        };
        w.event(Event::Load { app: APP, code: 1 });
        vec![w]
    }

    fn actions(&self, w: &World, out: &mut Vec<Act>) {
        if w.wrong.is_some() {
            return;
        }
        for task in TASKS {
            // The actor's messages are sent in order.
            if !w.sent.contains(&task) && (task != 4 || w.sent.contains(&3)) {
                out.push(Act::Send(task));
            }
            if w.sent.contains(&task) && !w.answered.contains_key(&task) && w.kills < KILLS {
                out.push(Act::Kill(task));
            }
        }
        if !w.sched.queue.is_empty() {
            out.push(Act::Next);
        }
        for (&task, (js, _)) in &w.js {
            if *js == Js::Op {
                out.push(Act::SettleOp(task));
            }
            if *js == Js::Running {
                if !w.asked.contains(&task) {
                    out.push(Act::Ask(task));
                }
                // One call waits on an op, which is enough to see it outlive another's cut-off.
                if task == 1 && !w.oped.contains(&task) {
                    out.push(Act::AwaitOp(task));
                }
                out.push(Act::Settle(task));
                if w.overruns < OVERRUNS {
                    out.push(Act::Overrun(task));
                }
            }
        }
        for &binding in w.working.keys().chain(&w.aborted) {
            out.push(Act::Answer(binding));
        }
        if w.loads < 1 {
            out.push(Act::Load);
        }
        if w.restarts < 1 && !w.js.is_empty() {
            out.push(Act::Restart);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Send(task) => {
                w.sent.insert(task);
                let e = if is_message(task) {
                    Event::Message { task, actor: ACTOR, app: APP }
                } else {
                    Event::Call { task, app: APP }
                };
                w.event(e);
            }
            Act::Next => w.event(Event::Next),
            Act::Ask(task) => {
                w.asked.insert(task);
                w.event(Event::Asked { task });
            }
            Act::Answer(binding) => {
                let late = w.aborted.remove(&binding);
                w.working.remove(&binding);
                let a = w.sched.step(Event::Answered { binding });
                if late && !a.is_empty() {
                    w.wrong(format!("an aborted binding's answer did {a:?}"));
                }
                w.apply(a);
            }
            Act::Settle(task) => w.event(Event::Settled { task }),
            Act::AwaitOp(task) => {
                w.oped.insert(task);
                w.js.get_mut(&task).expect("it runs").0 = Js::Op;
            }
            Act::SettleOp(task) => w.js.get_mut(&task).expect("it waits").0 = Js::Running,
            Act::Overrun(task) => {
                w.overruns += 1;
                w.beside_cut.extend(w.js.iter().filter(|(t, (js, _))| **t != task && *js == Js::Op).map(|(&t, _)| t));
                w.stopped.clear();
                w.event(Event::Kill { task, why: Why::RanOver });
                // Only itself, and its actor's other messages where it's one, as the actor's instance is made again.
                let others: Vec<Task> =
                    w.stopped.iter().copied().filter(|&t| t != task && !(is_message(task) && is_message(t))).collect();
                if !others.is_empty() {
                    w.wrong(format!("{task} cut off stopped {others:?} too"));
                }
            }
            Act::Kill(task) => {
                w.kills += 1;
                let was_running = matches!(w.js.get(&task), Some((Js::Running, _)));
                if matches!(w.js.get(&task), Some((Js::Waiting(_), _))) {
                    w.killed_waiting = true;
                }
                w.event(Event::Kill { task, why: Why::Killed });
                if w.js.contains_key(&task) || w.working.values().any(|&t| t == task) {
                    w.wrong(format!("{task} was killed but goes on"));
                }
                // A buffered `Settled` arriving after `Kill` must be ignored.
                if was_running {
                    let late = w.sched.step(Event::Settled { task });
                    if !late.is_empty() {
                        w.wrong(format!("{task} settled after kill: {late:?}"));
                    }
                }
            }
            Act::Load => {
                w.loads += 1;
                w.event(Event::Load { app: APP, code: 2 });
            }
            Act::Restart => {
                w.restarts += 1;
                let queued: Vec<Task> =
                    w.sent.iter().copied().filter(|t| !w.js.contains_key(t) && !w.answered.contains_key(t)).collect();
                w.event(Event::Restart);
                if !w.js.is_empty() || !w.working.is_empty() || w.instance.is_some() {
                    w.wrong("something outlived its isolate".into());
                }
                for &t in &queued {
                    if w.answered.contains_key(&t) {
                        w.wrong(format!("queued task {t} killed by isolate restart"));
                    }
                }
                if !queued.is_empty() && w.wrong.is_none() {
                    w.survived_restart = true;
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("nothing goes wrong", |_, w: &World| w.wrong.is_none()),
            Property::always("every task is answered once", |_, w: &World| {
                !w.quiet() || TASKS.iter().all(|t| w.answered.get(t) == Some(&1))
            }),
            Property::always("no binding works for a task that's done", |_, w: &World| {
                w.working.values().all(|t| !w.answered.contains_key(t))
            }),
            Property::always("old code is dropped once nothing runs on it", |_, w: &World| {
                let expected: BTreeMap<Code, usize> = w.instance.into_iter().map(|c| (c, 1)).collect();
                !w.quiet() || w.loads == 0 || (w.dropped.contains(&1) && w.sched.held == expected)
            }),
            Property::sometimes("a task killed while it waits on a binding", |_, w: &World| w.killed_waiting),
            Property::sometimes("a task waiting on an op as another is cut off finishes", |_, w: &World| {
                w.outlived_cut
            }),
            Property::sometimes("a call finishes on the code it started on after a new one loads", |_, w: &World| {
                w.finished_old
            }),
            Property::sometimes("the actor moves to new code between messages", |_, w: &World| {
                w.messages.len() == 2 && w.messages[0].1 == 1 && w.messages[1].1 == 2
            }),
            Property::sometimes("the actor answers a message while another waits on a binding", |_, w: &World| {
                w.answered_beside
            }),
            Property::sometimes("a queued task survives an isolate restart and finishes", |_, w: &World| {
                w.survived_restart
            }),
        ]
    }
}

#[test]
fn every_interleaving_the_engine_gives() {
    let checked = Tasks.checker().threads(cores()).spawn_bfs().join();
    println!("{} states", checked.unique_state_count());
    checked.assert_properties();
}

#[path = "../../../tooling/explore/pure.rs"]
mod pure;

/// Its step functions (`// @pure`) do no I/O themselves.
#[test]
fn pure() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}

/// The cores this machine gives a model check, which goes breadth first on all of them.
fn cores() -> usize {
    std::thread::available_parallelism().map_or(1, |n| n.get())
}
