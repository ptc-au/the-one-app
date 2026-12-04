// @pure
//! What a thread's processes do, as one step function: handed what happened (a message, a step that ended, one cut
//! off, a kill, a new version of an app's code), it returns what the engine does next. It does no I/O, so a check
//! (`checks/scheduler.rs`) gives it every interleaving the engine allows.
//!
//! A process is a mailbox, the code its next message runs on, and the step it runs, if any; its state is the
//! engine's. One message at a time per process. A process moves to its app's newest code between messages, the one it
//! runs finishing on the code it started on, as Erlang's do. A step that throws or is cut off is dropped, with its
//! message, and its process started again from `init` with the rest of its mailbox, as a supervisor would, until it
//! fails too often; then it's dead and whoever monitors it is told. Code no process holds is dropped: a process not
//! running a step moves to new code as it's loaded, and one running a step as it ends, so none holds old code for long.
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub type Pid = u64;
pub type Step = u32;
pub type Code = u32;
pub type App = u32;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Process<M> {
    pub app: App,
    pub code: Code,
    pub mailbox: VecDeque<M>,
    pub running: Option<Step>,
    /// When it was last started again, within the window.
    pub restarts: Vec<u64>,
    pub monitors: BTreeSet<Pid>,
}

/// How often a process may fail before it stays dead: `max` times in `window` ms, as a supervisor's intensity and
/// period.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Restarts {
    pub max: usize,
    pub window: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Scheduler<M> {
    pub procs: BTreeMap<Pid, Process<M>>,
    /// Processes with mail, not running, in the order they'll run.
    pub ready: VecDeque<Pid>,
    /// Each app's newest code.
    pub current: BTreeMap<App, Code>,
    /// The process each running step is for.
    pub steps: BTreeMap<Step, Pid>,
    pub next_step: Step,
    pub restarts: Restarts,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Event<M> {
    /// A new process of `app`, on its newest code, whose state its `init` makes.
    Spawn { pid: Pid, app: App },
    Deliver { to: Pid, msg: M },
    /// The engine can run another step.
    Next,
    /// A step returned its process's new state.
    Done { step: Step },
    /// A step threw, or was cut off for running too long; `now` in ms.
    Failed { step: Step, now: u64 },
    Kill { pid: Pid },
    Monitor { watcher: Pid, pid: Pid },
    /// A new version of `app`'s code, loaded beside the old.
    Load { app: App, code: Code },
    /// Hand a process to another thread, if it isn't mid-step.
    Leave { pid: Pid },
    /// Take a process from another thread, its state already loaded.
    Adopt { pid: Pid, app: App, mailbox: VecDeque<M>, monitors: BTreeSet<Pid> },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Why {
    Failed,
    Killed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Action<M> {
    /// Make a process's state with `init` of `code`.
    Init { pid: Pid, code: Code },
    /// Run `msg` on `code`.
    Run { pid: Pid, step: Step, code: Code, msg: M },
    /// Move a process from `from` to `code`, by `upgrade` of `code` if it has one.
    Upgrade { pid: Pid, code: Code, from: Code },
    /// Stop a step wherever it is: its JS if it runs, and every need it waits on.
    Cancel { step: Step },
    /// Forget a process's state.
    Forget { pid: Pid },
    /// Tell `to` that `pid` ended.
    Down { to: Pid, pid: Pid, why: Why },
    /// No process holds this code any more.
    Drop { code: Code },
    /// A process left for another thread, with its mail; its state is to be sent with it, then forgotten.
    Left { pid: Pid, app: App, mailbox: VecDeque<M>, monitors: BTreeSet<Pid> },
}

impl<M: Clone> Scheduler<M> {
    pub fn new(restarts: Restarts) -> Self {
        Self { procs: BTreeMap::new(), ready: VecDeque::new(), current: BTreeMap::new(), steps: BTreeMap::new(), next_step: 1, restarts }
    }

    pub fn step(&mut self, event: Event<M>) -> Vec<Action<M>> {
        match event {
            Event::Load { app, code } => {
                let old = self.current.insert(app, code);
                let mut out = vec![];
                for (&pid, p) in self.procs.iter_mut().filter(|(_, p)| p.app == app && p.running.is_none() && p.code != code) {
                    out.push(Action::Upgrade { pid, code, from: std::mem::replace(&mut p.code, code) });
                }
                out.extend(old.filter(|&old| old != code).and_then(|old| self.unless_held(old)));
                out
            }
            Event::Spawn { pid, app } => {
                let Some(&code) = self.current.get(&app) else { return vec![] };
                self.procs.insert(pid, Process { app, code, mailbox: VecDeque::new(), running: None, restarts: vec![], monitors: BTreeSet::new() });
                vec![Action::Init { pid, code }]
            }
            Event::Deliver { to, msg } => {
                let Some(p) = self.procs.get_mut(&to) else { return vec![] };
                p.mailbox.push_back(msg);
                if p.running.is_none() && p.mailbox.len() == 1 {
                    self.ready.push_back(to);
                }
                vec![]
            }
            Event::Monitor { watcher, pid } => match self.procs.get_mut(&pid) {
                Some(p) => {
                    p.monitors.insert(watcher);
                    vec![]
                }
                None => vec![Action::Down { to: watcher, pid, why: Why::Killed }],
            },
            Event::Next => self.next(),
            Event::Done { step } => {
                let Some(pid) = self.steps.remove(&step) else { return vec![] };
                let p = self.procs.get_mut(&pid).expect("a running step's process is alive");
                p.running = None;
                if !p.mailbox.is_empty() {
                    self.ready.push_back(pid);
                }
                let code = *self.current.get(&p.app).expect("a process's app has code");
                if p.code == code {
                    return vec![];
                }
                let from = std::mem::replace(&mut p.code, code);
                let mut out = vec![Action::Upgrade { pid, code, from }];
                out.extend(self.unless_held(from));
                out
            }
            Event::Failed { step, now } => {
                let Some(pid) = self.steps.remove(&step) else { return vec![] };
                let window = self.restarts.window;
                let p = self.procs.get_mut(&pid).expect("a running step's process is alive");
                p.running = None;
                p.restarts.retain(|&t| now.saturating_sub(t) < window);
                if p.restarts.len() >= self.restarts.max {
                    return self.end(pid, Why::Failed);
                }
                p.restarts.push(now);
                let code = *self.current.get(&p.app).expect("a process's app has code");
                let old = std::mem::replace(&mut p.code, code);
                if !p.mailbox.is_empty() {
                    self.ready.push_back(pid);
                }
                let mut out = vec![Action::Init { pid, code }];
                if old != code {
                    out.extend(self.unless_held(old));
                }
                out
            }
            Event::Leave { pid } => {
                let Some(p) = self.procs.get(&pid) else { return vec![] };
                if p.running.is_some() {
                    return vec![];
                }
                let p = self.procs.remove(&pid).expect("it's here");
                self.ready.retain(|&r| r != pid);
                let mut out = vec![Action::Left { pid, app: p.app, mailbox: p.mailbox, monitors: p.monitors }];
                out.extend(self.unless_held(p.code));
                out
            }
            Event::Adopt { pid, app, mailbox, monitors } => {
                let Some(&code) = self.current.get(&app) else { return vec![] };
                if !mailbox.is_empty() {
                    self.ready.push_back(pid);
                }
                self.procs.insert(pid, Process { app, code, mailbox, running: None, restarts: vec![], monitors });
                vec![]
            }
            Event::Kill { pid } => {
                let Some(p) = self.procs.get(&pid) else { return vec![] };
                let mut out = vec![];
                if let Some(step) = p.running {
                    self.steps.remove(&step);
                    out.push(Action::Cancel { step });
                }
                out.extend(self.end(pid, Why::Killed));
                out
            }
        }
    }

    /// The next ready process's next message.
    fn next(&mut self) -> Vec<Action<M>> {
        let Some(pid) = self.ready.pop_front() else { return vec![] };
        let step = self.next_step;
        self.next_step += 1;
        let p = self.procs.get_mut(&pid).expect("a ready process is alive");
        let msg = p.mailbox.pop_front().expect("a ready process has mail");
        p.running = Some(step);
        self.steps.insert(step, pid);
        vec![Action::Run { pid, step, code: p.code, msg }]
    }

    fn end(&mut self, pid: Pid, why: Why) -> Vec<Action<M>> {
        let p = self.procs.remove(&pid).expect("an ending process is alive");
        self.ready.retain(|&r| r != pid);
        let mut out = vec![Action::Forget { pid }];
        out.extend(p.monitors.into_iter().map(|to| Action::Down { to, pid, why: why.clone() }));
        out.extend(self.unless_held(p.code));
        out
    }

    /// Drops `code` when it's no app's newest and no process holds it.
    fn unless_held(&self, code: Code) -> Option<Action<M>> {
        let held = self.current.values().any(|&c| c == code) || self.procs.values().any(|p| p.code == code);
        (!held).then_some(Action::Drop { code })
    }
}
