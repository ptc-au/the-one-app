//! A thread's processes, checked with Stateright in every interleaving the engine allows: messages arriving, steps
//! ending, throwing or cut off, a new version of the app's code loaded mid-message, a process killed while its step
//! waits, a cancelled step's end still coming back, and a process moving to another thread and back, its mail
//! forwarded there meanwhile (as `node.rs` does). What decides is the real `Scheduler::step`; the engine is the
//! environment, bound only by what our engine (`src/engine.rs`) does:
//!
//! - it runs a step only when the scheduler says `Run`, and tells it each running step's end at most once;
//! - after `Cancel` a step's end may still come back (a promise that settled before the cancel was seen).
//!
//! `cargo test -p runtime --test scheduler`.
use runtime::scheduler::{Action, Event, Pid, Restarts, Scheduler, Step, Why};
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

const PROCS: [Pid; 2] = [1, 2];
/// Messages each process is sent, numbered from 1.
const MAIL: u8 = 2;
const FAILS: u8 = 1;
const LOADS: u32 = 1;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct World {
    sched: Scheduler<u8>,
    /// Steps the engine runs, and each one's process and message.
    running: BTreeMap<Step, (Pid, u8)>,
    /// Steps cancelled whose end may still come back.
    cancelled: BTreeSet<Step>,
    sent: BTreeMap<Pid, u8>,
    /// Each message a process finished, in order.
    finished: BTreeMap<Pid, Vec<u8>>,
    /// Each message a process dropped when its step failed.
    dropped: BTreeMap<Pid, Vec<u8>>,
    /// The code each process holds as the engine sees it.
    held: BTreeMap<Pid, u32>,
    dropped_code: BTreeSet<u32>,
    killed: BTreeSet<Pid>,
    /// Processes on another thread: their mail and monitors.
    away: BTreeMap<Pid, (std::collections::VecDeque<u8>, BTreeSet<Pid>)>,
    moves: u8,
    downs: Vec<(Pid, Pid)>,
    fails: u8,
    loads: u32,
    /// What went wrong, if anything.
    wrong: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    Send(Pid),
    Next,
    Done(Step),
    Fail(Step),
    Kill(Pid),
    Load,
    LateEnd(Step),
    Leave(Pid),
    Return(Pid),
}

struct Processes;

impl World {
    fn apply(&mut self, actions: Vec<Action<u8>>) {
        for a in actions {
            match a {
                Action::Init { pid, code } => {
                    self.held.insert(pid, code);
                }
                Action::Upgrade { pid, code, from } => {
                    if self.running.values().any(|(p, _)| *p == pid) {
                        self.wrong = Some(format!("{pid} moved to new code mid-step"));
                    }
                    if self.held.get(&pid) != Some(&from) || self.sched.current[&0] != code {
                        self.wrong = Some(format!("{pid} moved from {from} to {code} where it held {:?}", self.held.get(&pid)));
                    }
                    self.held.insert(pid, code);
                }
                Action::Run { pid, step, code, msg } => {
                    if self.killed.contains(&pid) {
                        self.wrong = Some(format!("{pid} ran after it was killed"));
                    }
                    if self.running.values().any(|(p, _)| *p == pid) {
                        self.wrong = Some(format!("{pid} ran two steps at once"));
                    }
                    let current = self.sched.current[&0];
                    if code != current {
                        self.wrong = Some(format!("{pid} ran on {code}, not its app's newest {current}"));
                    }
                    if self.held[&pid] != code {
                        self.wrong = Some(format!("{pid} ran on {code} where it held {}", self.held[&pid]));
                    }
                    if self.dropped_code.contains(&code) {
                        self.wrong = Some(format!("{pid} ran on dropped code {code}"));
                    }
                    self.held.insert(pid, code);
                    self.running.insert(step, (pid, msg));
                }
                Action::Cancel { step } => {
                    self.running.remove(&step);
                    self.cancelled.insert(step);
                }
                Action::Forget { pid } => {
                    self.held.remove(&pid);
                }
                Action::Down { to, pid, why } => {
                    if why == Why::Killed && !self.killed.contains(&pid) {
                        self.wrong = Some(format!("{pid} was said killed but wasn't"));
                    }
                    self.downs.push((to, pid));
                }
                Action::Left { pid, mailbox, monitors, .. } => {
                    if self.running.values().any(|(p, _)| *p == pid) {
                        self.wrong = Some(format!("{pid} left mid-step"));
                    }
                    self.held.remove(&pid);
                    self.away.insert(pid, (mailbox, monitors));
                }
                Action::Drop { code } => {
                    let in_use = self.held.values().any(|&c| c == code) || self.sched.current.values().any(|&c| c == code);
                    if in_use {
                        self.wrong = Some(format!("code {code} dropped while held"));
                    }
                    self.dropped_code.insert(code);
                }
            }
        }
    }

    fn quiet(&self) -> bool {
        self.sched.ready.is_empty() && self.running.is_empty() && self.away.is_empty()
    }
}

impl Model for Processes {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        let mut w = World {
            sched: Scheduler::new(Restarts { max: 1, window: 1_000 }),
            running: BTreeMap::new(),
            cancelled: BTreeSet::new(),
            sent: BTreeMap::new(),
            finished: BTreeMap::new(),
            dropped: BTreeMap::new(),
            held: BTreeMap::new(),
            dropped_code: BTreeSet::new(),
            killed: BTreeSet::new(),
            away: BTreeMap::new(),
            moves: 0,
            downs: vec![],
            fails: 0,
            loads: 0,
            wrong: None,
        };
        let a = w.sched.step(Event::Load { app: 0, code: 1 });
        w.apply(a);
        for pid in PROCS {
            let a = w.sched.step(Event::Spawn { pid, app: 0 });
            w.apply(a);
        }
        let a = w.sched.step(Event::Monitor { watcher: 1, pid: 2 });
        w.apply(a);
        vec![w]
    }

    fn actions(&self, w: &World, out: &mut Vec<Act>) {
        if w.wrong.is_some() {
            return;
        }
        for pid in PROCS {
            if w.sent.get(&pid).copied().unwrap_or(0) < MAIL {
                out.push(Act::Send(pid));
            }
            if w.killed.is_empty() && w.sched.procs.contains_key(&pid) {
                out.push(Act::Kill(pid));
            }
            if w.moves < 1 && w.sched.procs.contains_key(&pid) {
                out.push(Act::Leave(pid));
            }
            if w.away.contains_key(&pid) {
                out.push(Act::Return(pid));
            }
        }
        if !w.sched.ready.is_empty() {
            out.push(Act::Next);
        }
        for &step in w.running.keys() {
            out.push(Act::Done(step));
            if w.fails < FAILS {
                out.push(Act::Fail(step));
            }
        }
        for &step in &w.cancelled {
            out.push(Act::LateEnd(step));
        }
        if w.loads < LOADS {
            out.push(Act::Load);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Send(pid) => {
                let n = w.sent.entry(pid).or_default();
                *n += 1;
                let msg = *n;
                if let Some((mail, _)) = w.away.get_mut(&pid) {
                    mail.push_back(msg);
                } else {
                    let a = w.sched.step(Event::Deliver { to: pid, msg });
                    w.apply(a);
                }
            }
            Act::Next => {
                let a = w.sched.step(Event::Next);
                w.apply(a);
            }
            Act::Done(step) => {
                let (pid, msg) = w.running.remove(&step)?;
                w.finished.entry(pid).or_default().push(msg);
                let a = w.sched.step(Event::Done { step });
                w.apply(a);
            }
            Act::Fail(step) => {
                let (pid, msg) = w.running.remove(&step)?;
                w.dropped.entry(pid).or_default().push(msg);
                w.fails += 1;
                let a = w.sched.step(Event::Failed { step, now: 0 });
                w.apply(a);
            }
            Act::LateEnd(step) => {
                w.cancelled.remove(&step);
                let a = w.sched.step(Event::Done { step });
                if !a.is_empty() {
                    w.wrong = Some(format!("a cancelled step's end did {a:?}"));
                }
            }
            Act::Kill(pid) => {
                w.killed.insert(pid);
                let a = w.sched.step(Event::Kill { pid });
                w.apply(a);
                if w.running.values().any(|(p, _)| *p == pid) {
                    w.wrong = Some(format!("{pid} was killed but its step goes on"));
                }
            }
            Act::Leave(pid) => {
                w.moves += 1;
                let a = w.sched.step(Event::Leave { pid });
                w.apply(a);
            }
            Act::Return(pid) => {
                let (mailbox, monitors) = w.away.remove(&pid)?;
                let a = w.sched.step(Event::Adopt { pid, app: 0, mailbox, monitors });
                w.apply(a);
                w.held.insert(pid, w.sched.current[&0]);
            }
            Act::Load => {
                w.loads += 1;
                let a = w.sched.step(Event::Load { app: 0, code: 1 + w.loads });
                w.apply(a);
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("nothing goes wrong", |_, w: &World| w.wrong.is_none()),
            // Each message a live process was sent is finished once, in order, or dropped with the step it failed in:
            // a new version of its code loses none.
            Property::always("no message lost or run twice", |_, w: &World| {
                !w.quiet()
                    || PROCS.iter().filter(|p| !w.killed.contains(p)).all(|p| {
                        let mut seen: Vec<u8> = w.finished.get(p).cloned().unwrap_or_default();
                        seen.extend(w.dropped.get(p).cloned().unwrap_or_default());
                        seen.sort();
                        let sent: Vec<u8> = (1..=w.sent.get(p).copied().unwrap_or(0)).collect();
                        let finished = w.finished.get(p).cloned().unwrap_or_default();
                        seen == sent && finished.windows(2).all(|x| x[0] < x[1])
                    })
            }),
            Property::always("whoever monitors a killed process is told once", |_, w: &World| {
                !w.killed.contains(&2) || w.killed.contains(&1) || w.downs.iter().filter(|d| **d == (1, 2)).count() == 1
            }),
            Property::always("old code is dropped once no step runs on it", |_, w: &World| {
                w.loads == 0 || !w.running.is_empty() || (!w.held.values().any(|&c| c == 1) && w.dropped_code.contains(&1))
            }),
            Property::sometimes("a process moves to new code mid-mailbox", |_, w: &World| {
                w.loads > 0 && w.held.values().any(|&c| c == 2) && w.finished.values().any(|f| f.len() == 2)
            }),
            Property::sometimes("a process killed while its step waits", |_, w: &World| !w.cancelled.is_empty()),
            Property::sometimes("a process moves away with mail and back", |_, w: &World| w.away.values().any(|(m, _)| !m.is_empty())),
        ]
    }
}

#[test]
fn every_interleaving_the_engine_gives() {
    let checked = Processes.checker().spawn_bfs().join();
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
