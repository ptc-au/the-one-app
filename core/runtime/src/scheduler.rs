// @pure
//! What a thread does with its calls and actors, as one step function: handed what happened (a call, a message to an
//! actor, a binding asked for or answered, a task settled, killed or cut off, a new version of an app's code), it
//! returns what the engine does next. It does no I/O, so a check (`checks/scheduler.rs`) gives it every interleaving
//! the engine allows.
//!
//! A task is a call of a query or mutation, or one message to an actor. It starts on its app's newest code and runs to
//! its next `await`, so the thread's other tasks run while it waits on a binding. Killing a task, or cutting it off for
//! running too long, aborts every binding it waits on, so no binding's answer reaches it and none goes on working for
//! it, and fails it. A version of an app's code is held by each task running on it and by each actor instance made
//! from it, and dropped once it's no app's newest and nothing holds it: running calls finish on the code they started
//! on. An actor's messages run at once, each to its next `await` in turn, as a Durable Object's do, so one that waits
//! long never holds up the rest (its own `blockConcurrencyWhile` holds them where it must). As a Durable Object resets
//! when its code is updated, a new version forgets the app's instances and fails the messages they're running, and an
//! instance is made again on the new code at its next message, from its storage.
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// A call, or one message to an actor.
pub type Task = u64;
/// One binding call a task waits on.
pub type Binding = u64;
pub type Code = u32;
pub type App = u32;
pub type ActorId = u64;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct TaskState {
    pub app: App,
    pub actor: Option<ActorId>,
    /// The code it runs on, once started.
    pub code: Option<Code>,
    pub waits: BTreeSet<Binding>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Actor {
    pub app: App,
    /// The code its instance was made from, while it has one.
    pub code: Option<Code>,
    /// Its messages started and not yet ended.
    pub running: BTreeSet<Task>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct Scheduler {
    /// Each app's newest code.
    pub current: BTreeMap<App, Code>,
    /// How many tasks and actor instances hold each version.
    pub held: BTreeMap<Code, usize>,
    /// Tasks ready to start, in the order they came.
    pub queue: VecDeque<Task>,
    pub tasks: BTreeMap<Task, TaskState>,
    pub actors: BTreeMap<ActorId, Actor>,
    pub next_binding: Binding,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Why {
    Killed,
    /// Its JavaScript ran past the cut-off without an `await`.
    RanOver,
    /// Its isolate reached its heap limit and was made again.
    OutOfMemory,
    /// Its next step was dropped with another task's that ran over, or its actor's instance as another message on it
    /// stopped.
    Stopped,
    /// A new version of its app's code loaded while it ran on its actor's instance, which a new version resets.
    Updated,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Event {
    Call {
        task: Task,
        app: App,
    },
    Message {
        task: Task,
        actor: ActorId,
        app: App,
    },
    /// The engine can start another task.
    Next,
    /// A task's JavaScript asked for a binding.
    Asked {
        task: Task,
    },
    Answered {
        binding: Binding,
    },
    /// A task's promise settled, with what it returned or threw.
    Settled {
        task: Task,
    },
    Kill {
        task: Task,
        why: Why,
    },
    /// A new version of `app`'s code, loaded beside the old.
    Load {
        app: App,
        code: Code,
    },
    /// The isolate was made again: nothing in it is left.
    Restart,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Action {
    /// Make the actor's instance from `code`, in place of any it had.
    Construct { actor: ActorId, code: Code },
    /// Run the task's function on `code`.
    Start { task: Task, code: Code },
    /// The binding the task asked for has this id: do it.
    Wait { task: Task, binding: Binding },
    /// Refuse a binding to a task that's gone.
    Refuse { task: Task },
    /// Hand a binding's answer to its task.
    Resume { task: Task, binding: Binding },
    /// Stop a binding's work and drop it: its answer goes nowhere.
    Abort { binding: Binding },
    /// The task's answer goes to its caller: what it returned or threw, or why it was killed.
    Answer { task: Task, killed: Option<Why> },
    /// Forget the actor's instance.
    Evict { actor: ActorId },
    /// Nothing holds this code any more.
    Drop { code: Code },
}

impl Scheduler {
    pub fn step(&mut self, event: Event) -> Vec<Action> {
        match event {
            Event::Call { task, app } => {
                self.tasks.insert(task, TaskState { app, actor: None, code: None, waits: BTreeSet::new() });
                self.queue.push_back(task);
                vec![]
            }
            Event::Message { task, actor, app } => {
                self.tasks.insert(task, TaskState { app, actor: Some(actor), code: None, waits: BTreeSet::new() });
                self.actors.entry(actor).or_insert(Actor { app, code: None, running: BTreeSet::new() });
                self.queue.push_back(task);
                vec![]
            }
            Event::Next => self.next(),
            Event::Asked { task } => match self.tasks.get_mut(&task) {
                Some(t) if t.code.is_some() => {
                    let binding = self.next_binding;
                    self.next_binding += 1;
                    t.waits.insert(binding);
                    vec![Action::Wait { task, binding }]
                }
                _ => vec![Action::Refuse { task }],
            },
            Event::Answered { binding } => {
                let Some((&task, t)) = self.tasks.iter_mut().find(|(_, t)| t.waits.contains(&binding)) else {
                    return vec![];
                };
                t.waits.remove(&binding);
                vec![Action::Resume { task, binding }]
            }
            Event::Settled { task } => {
                if !self.tasks.get(&task).is_some_and(|t| t.code.is_some()) {
                    return vec![];
                }
                // What it returned or threw goes to its caller; an actor's instance stays, as a Durable Object's does.
                let mut out = vec![Action::Answer { task, killed: None }];
                out.extend(self.end(task));
                out
            }
            Event::Kill { task, why } => {
                let Some(t) = self.tasks.get(&task) else { return vec![] };
                let mut out: Vec<Action> = t.waits.iter().map(|&binding| Action::Abort { binding }).collect();
                let started = t.code.is_some();
                let actor = t.actor.filter(|_| started);
                out.push(Action::Answer { task, killed: Some(why.clone()) });
                if started {
                    out.extend(self.end(task));
                } else {
                    self.queue.retain(|&q| q != task);
                    self.tasks.remove(&task);
                }
                // Stopped mid-message, its instance may be half-changed, or wait on what never comes: it's made again
                // at the next message, and the messages running on it now go with it.
                if let Some(actor) = actor.filter(|a| self.actors.get(a).is_some_and(|a| a.code.is_some())) {
                    out.extend(self.reset(actor, Why::Stopped));
                }
                out
            }
            Event::Load { app, code } => {
                let old = self.current.insert(app, code);
                let mut out = vec![];
                let instances: Vec<ActorId> = self
                    .actors
                    .iter()
                    .filter(|(_, a)| a.app == app && a.code.is_some_and(|c| c != code))
                    .map(|(&id, _)| id)
                    .collect();
                for actor in instances {
                    out.extend(self.reset(actor, Why::Updated));
                }
                // Unless evicting its last instance dropped it already.
                if let Some(drop) = old.filter(|&old| old != code).and_then(|old| self.unless_held(old))
                    && !out.contains(&drop)
                {
                    out.push(drop);
                }
                out
            }
            Event::Restart => {
                let mut out = vec![];
                let tasks: Vec<Task> = self.tasks.iter().filter(|(_, t)| t.code.is_some()).map(|(&id, _)| id).collect();
                for task in tasks {
                    out.extend(self.step(Event::Kill { task, why: Why::OutOfMemory }));
                }
                let actors: Vec<ActorId> = self.actors.keys().copied().collect();
                for actor in actors {
                    out.extend(self.evict(actor));
                }
                out
            }
        }
    }

    /// Starts the next ready task, making its actor's instance first if it has none on its app's newest code.
    fn next(&mut self) -> Vec<Action> {
        let Some(task) = self.queue.pop_front() else { return vec![] };
        let t = self.tasks.get_mut(&task).expect("a queued task is known");
        let code = *self.current.get(&t.app).expect("a task's app has code");
        t.code = Some(code);
        *self.held.entry(code).or_default() += 1;
        let mut out = vec![];
        if let Some(actor) = t.actor {
            let a = self.actors.get_mut(&actor).expect("a message's actor is known");
            a.running.insert(task);
            if a.code != Some(code) {
                let old = a.code.replace(code);
                *self.held.entry(code).or_default() += 1;
                out.push(Action::Construct { actor, code });
                if let Some(old) = old {
                    out.extend(self.release(old));
                }
            }
        }
        out.push(Action::Start { task, code });
        out
    }

    /// A started task is done: its code is released.
    fn end(&mut self, task: Task) -> Vec<Action> {
        let t = self.tasks.remove(&task).expect("an ending task is known");
        if let Some(a) = t.actor.and_then(|a| self.actors.get_mut(&a)) {
            a.running.remove(&task);
        }
        t.code.map(|c| self.release(c)).unwrap_or_default()
    }

    /// Forgets the actor's instance, failing the messages running on it, as a Durable Object resets.
    fn reset(&mut self, actor: ActorId, why: Why) -> Vec<Action> {
        let mut out = self.evict(actor);
        let running: Vec<Task> = self.actors.get(&actor).map(|a| a.running.iter().copied().collect()).unwrap_or_default();
        for task in running {
            out.extend(self.step(Event::Kill { task, why: why.clone() }));
        }
        out
    }

    fn evict(&mut self, actor: ActorId) -> Vec<Action> {
        let Some(code) = self.actors.get_mut(&actor).and_then(|a| a.code.take()) else { return vec![] };
        let mut out = vec![Action::Evict { actor }];
        out.extend(self.release(code));
        out
    }

    fn release(&mut self, code: Code) -> Vec<Action> {
        let n = self.held.get_mut(&code).expect("released code is held");
        *n -= 1;
        if *n == 0 {
            self.held.remove(&code);
        }
        self.unless_held(code).into_iter().collect()
    }

    /// Drops `code` when it's no app's newest and nothing holds it.
    fn unless_held(&self, code: Code) -> Option<Action> {
        let held = self.current.values().any(|&c| c == code) || self.held.contains_key(&code);
        (!held).then_some(Action::Drop { code })
    }
}
