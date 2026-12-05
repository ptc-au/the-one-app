//! A server taking a code-only build in place (`serve/code.rs`), checked in every interleaving:
//! `cargo test -p runtime --test code_swap`.
//!
//! One machine, its work folder shared by every server process on it. The core publishes builds: code-only ones on
//! the runtime running, and one on a new runtime, which the program keeping the server running starts beside the one
//! running (a takeover), as `clients/cli/src/serving/update.rs` does. Each process runs a code; each call takes the
//! code running as it begins (`Server::code`, an `Arc`) and holds it until it ends, reading its folder at any step in
//! between. A folder of code is held with a shared lock by each process holding it, and goes as the last holder in a
//! process lets go, or as a server starts, where no process holds it (`remove_unheld`). The decisions are the real
//! ones: whether a build is taken in place (`in_place_to`), and which code a server starts on (`started_on`).
//!
//! The outside world is the opponent: the update names any published build at any time, a machine restarts a
//! process at any step (losing its calls, as any crash does, and starting it again on the build its program put in
//! place), and the new runtime starts beside at any time, the old process then stopping once its calls end.
//! In every run:
//! - no call reads a folder of code that's gone, nor another build's code than the one it began with;
//! - no call is answered twice, and every call of a process that wasn't restarted is answered;
//! - a process restarted on the same runtime runs the newest code it took, never an older one.
use runtime::serve::code::{in_place_to, started_on};
use runtime::serve::presence::Pair;
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;

/// A build of the core, by its count; its runtime is `RUNTIME[b]`.
type B = u8;
/// Build 1 is what the machine started on; 2 and 3 change only code; 4 has a new runtime, and 5 changes only code on it.
const RUNTIME: [u8; 6] = [0, 1, 1, 1, 2, 2];
const BOOTED: B = 1;
const NEW_RUNTIME: B = 4;

fn name(b: B) -> String {
    format!("0.1.0+{b}.c{b}")
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Folder {
    runtime: u8,
    /// Processes holding it, each with one lock while any of its holders holds it.
    locks: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Proc {
    /// The build its program started it as, whose runtime it runs.
    booted: B,
    /// The code it runs: `booted`'s own, or a folder it took in place.
    running: B,
    /// Holders of each code in it: the server itself for the one running, and each call under way.
    holders: BTreeMap<B, u8>,
    alive: bool,
    /// Stopping, as the build beside it took over: it takes no new call.
    stopping: bool,
    /// The newest code it took in place, which a restart must not run older than.
    took: B,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Call {
    process: usize,
    code: B,
    answered: u8,
    /// Its process was restarted under it.
    lost: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    folders: BTreeMap<B, Folder>,
    procs: Vec<Proc>,
    calls: Vec<Call>,
    restarts: u8,
    read_gone: bool,
    read_other: bool,
    went_back: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    Begin(usize),
    Read(usize),
    End(usize),
    /// The update names build `b` to process `p`.
    Update(usize, B),
    /// The program starts build `b` beside the one running: the new runtime, or a code-only build it couldn't take in
    /// place, which the program then takes as any build.
    Beside(B),
    /// The build beside never takes over, and the program goes back to the build before (`didnt_start`).
    WentBack,
    Restart(usize),
}

const CALLS: usize = 3;
const RESTARTS: u8 = 1;

impl World {
    fn release(&mut self, p: usize, code: B) {
        let process = &mut self.procs[p];
        let left = process.holders.get_mut(&code).expect("a holder");
        *left -= 1;
        if *left == 0 {
            process.holders.remove(&code);
            let own = code == process.booted;
            if !own {
                self.unlock_and_remove(code);
            }
        }
    }

    fn unlock_and_remove(&mut self, code: B) {
        if let Some(folder) = self.folders.get_mut(&code) {
            folder.locks -= 1;
            if folder.locks == 0 {
                self.folders.remove(&code);
            }
        }
    }

    /// Process `p` ends at once: its calls are lost, and its locks go with it.
    fn crash(&mut self, p: usize) {
        for call in self.calls.iter_mut().filter(|c| c.process == p && c.answered == 0) {
            call.lost = true;
        }
        let held: Vec<B> = self.procs[p].holders.keys().copied().filter(|b| *b != self.procs[p].booted).collect();
        for b in held {
            if let Some(folder) = self.folders.get_mut(&b) {
                folder.locks -= 1;
            }
        }
        self.procs[p].holders.clear();
    }

    /// A process started on `booted`: it runs the code `started_on` chooses, and removes every other folder no process
    /// holds.
    fn start(&mut self, booted: B) -> Proc {
        let found: Vec<(String, Option<String>)> =
            self.folders.iter().map(|(b, f)| (name(*b), Some(f.runtime.to_string()))).collect();
        let runtime = RUNTIME[booted as usize].to_string();
        let chosen = started_on(&name(booted), Some(&runtime), &found);
        let running = chosen.map_or(booted, |n| self.folders.keys().copied().find(|b| name(*b) == n).expect("a folder found"));
        self.folders.retain(|b, f| *b == running || f.locks > 0);
        if running != booted {
            self.folders.get_mut(&running).expect("chosen").locks += 1;
        }
        Proc { booted, running, holders: BTreeMap::from([(running, 1)]), alive: true, stopping: false, took: running }
    }
}

struct Swap;

impl Model for Swap {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        let mut world = World { folders: BTreeMap::new(), procs: vec![], calls: vec![], restarts: 0, read_gone: false, read_other: false, went_back: false };
        let first = world.start(BOOTED);
        world.procs.push(first);
        vec![world]
    }

    fn actions(&self, w: &World, acts: &mut Vec<Act>) {
        for (p, process) in w.procs.iter().enumerate() {
            if !process.alive {
                continue;
            }
            if !process.stopping && w.calls.len() < CALLS {
                acts.push(Act::Begin(p));
            }
            if !process.stopping {
                for b in [2, 3, NEW_RUNTIME, 5] {
                    if b > process.running {
                        acts.push(Act::Update(p, b));
                    }
                }
            }
            if w.restarts < RESTARTS {
                acts.push(Act::Restart(p));
            }
        }
        for (c, call) in w.calls.iter().enumerate() {
            if call.answered == 0 && !call.lost {
                acts.push(Act::Read(c));
                acts.push(Act::End(c));
            }
        }
        if w.procs.len() == 1 && w.procs[0].alive {
            acts.extend([3, NEW_RUNTIME].into_iter().filter(|b| *b > w.procs[0].running).map(Act::Beside));
        }
        if w.procs.len() == 2 && w.procs[1].alive {
            acts.push(Act::WentBack);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Begin(p) => {
                let code = w.procs[p].running;
                *w.procs[p].holders.get_mut(&code).expect("running is held") += 1;
                w.calls.push(Call { process: p, code, answered: 0, lost: false });
            }
            Act::Read(c) => {
                let call = &w.calls[c];
                let process = &w.procs[call.process];
                if call.code != process.booted && !w.folders.contains_key(&call.code) {
                    w.read_gone = true;
                }
                if !process.holders.contains_key(&call.code) {
                    w.read_other = true;
                }
            }
            Act::End(c) => {
                w.calls[c].answered += 1;
                let (p, code) = (w.calls[c].process, w.calls[c].code);
                w.release(p, code);
                let process = &w.procs[p];
                // A process stopping ends once its calls have.
                if process.stopping && process.holders.values().sum::<u8>() == 1 {
                    let running = process.running;
                    w.release(p, running);
                    w.procs[p].alive = false;
                }
            }
            Act::Update(p, b) => {
                let process = &w.procs[p];
                let runtime = RUNTIME[process.booted as usize].to_string();
                let listed = RUNTIME[b as usize].to_string();
                let target = Pair { build: Some(name(b)), program: None };
                if !in_place_to(Some(&runtime), Some(&listed), Some(&name(b)), &target, None) {
                    return None;
                }
                // `take`: a folder that's there is used as it is; else it's downloaded.
                let folder = w.folders.entry(b).or_insert(Folder { runtime: RUNTIME[b as usize], locks: 0 });
                folder.locks += 1;
                let was = w.procs[p].running;
                w.procs[p].holders.insert(b, 1);
                w.procs[p].running = b;
                w.procs[p].took = w.procs[p].took.max(b);
                w.release(p, was);
            }
            Act::Beside(b) => {
                // It starts beside, then the old one stops taking calls and ends once they have.
                let new = w.start(b);
                w.procs.push(new);
                w.procs[0].stopping = true;
                if w.procs[0].holders.values().sum::<u8>() == 1 {
                    let running = w.procs[0].running;
                    w.release(0, running);
                    w.procs[0].alive = false;
                }
            }
            Act::WentBack => {
                w.crash(1);
                w.procs[1].alive = false;
                // The one before stays where it hadn't stopped yet, and is started again where it had.
                if w.procs[0].alive {
                    w.procs[0].stopping = false;
                } else {
                    let again = w.start(BOOTED);
                    w.procs[0] = again;
                }
            }
            Act::Restart(p) => {
                w.restarts += 1;
                w.crash(p);
                let (booted, took, stopping) = (w.procs[p].booted, w.procs[p].took, w.procs[p].stopping);
                if stopping {
                    w.procs[p].alive = false;
                    w.procs[p].holders.clear();
                } else {
                    let again = w.start(booted);
                    if again.running < took {
                        w.went_back = true;
                    }
                    w.procs[p] = Proc { took: took.max(again.running), ..again };
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("no call reads code that's gone", |_, w: &World| !w.read_gone),
            Property::always("no call reads another build's code", |_, w: &World| !w.read_other),
            Property::always("no process runs another runtime's code", |_, w: &World| {
                w.procs.iter().all(|p| !p.alive || RUNTIME[p.running as usize] == RUNTIME[p.booted as usize])
            }),
            Property::always("no process runs older code than it started as", |_, w: &World| {
                w.procs.iter().all(|p| !p.alive || p.running >= p.booted)
            }),
            Property::always("no call is answered twice", |_, w: &World| w.calls.iter().all(|c| c.answered <= 1)),
            Property::always("a restart never runs older code than it took", |_, w: &World| !w.went_back),
            Property::eventually("every call not lost to a restart is answered", |_, w: &World| {
                w.calls.iter().all(|c| c.lost || c.answered == 1) && w.calls.len() == CALLS
            }),
            Property::sometimes("a call ends on old code after a swap", |_, w: &World| {
                w.calls.iter().any(|c| c.answered == 1 && c.code == BOOTED) && w.procs[0].running > BOOTED
            }),
            Property::sometimes("code taken in place goes once idle", |_, w: &World| {
                w.procs[0].running == 3 && !w.folders.contains_key(&2) && w.calls.iter().any(|c| c.code == 2 && c.answered == 1)
            }),
        ]
    }
}

#[test]
fn code_swap() {
    let checker = Swap.checker().threads(4).spawn_bfs().join();
    checker.assert_properties();
    eprintln!("{} states", checker.unique_state_count());
}
