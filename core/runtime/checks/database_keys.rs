//! An encrypted database's lease under per-call keys (port of `apps/database/server/checks/keys.exs`).
//!
//! Two servers hold the lease in turn: `a` (slot keys while slot exists, else edge per-call keys)
//! and `b` (edge per-call keys). Opponent interleaves key rotation, slot deletion, missing edge keys,
//! and lease handovers.
//!
//! Invariants:
//! - No call bringing non-forgotten keys runs under forgotten keys.
//! - No call of the same encrypted artifact closes the lease.
//! Mutants `reference` (always `Other`) and `first` (always keep old keys) are verified killed.
use runtime::database::lease::{self, Codec, KeyDecision};
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Server {
    A,
    B,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Real,
    MutantReference,
    MutantFirst,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum CallStep {
    Idle,
    Opened(Option<Codec>),
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    epoch: u64,
    next_key_id: u64,
    slot: Option<u64>,
    forgotten: BTreeSet<u64>,
    leases: BTreeMap<Server, Codec>,
    calls: [CallStep; 4], // a1, a2, b1, b2
    rotated: bool,
    deleted: bool,
    stopped: bool,
    broken: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    OpenCall(usize),
    RunCall(usize),
    Rotate,
    DeleteSlot,
    StopA,
}

struct KeysModel {
    mode: Mode,
}

impl KeysModel {
    fn call_spec(idx: usize) -> (Server, bool) {
        match idx {
            0 | 1 => (Server::A, true),
            2 => (Server::B, true),
            _ => (Server::B, false),
        }
    }
}

impl Model for KeysModel {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            epoch: 1,
            next_key_id: 2,
            slot: Some(1),
            forgotten: BTreeSet::new(),
            leases: BTreeMap::new(),
            calls: [CallStep::Idle, CallStep::Idle, CallStep::Idle, CallStep::Idle],
            rotated: false,
            deleted: false,
            stopped: false,
            broken: None,
        }]
    }

    fn actions(&self, w: &World, out: &mut Vec<Act>) {
        if w.broken.is_some() {
            return;
        }
        for i in 0..4 {
            match w.calls[i] {
                CallStep::Idle => out.push(Act::OpenCall(i)),
                CallStep::Opened(_) => out.push(Act::RunCall(i)),
                CallStep::Done => {}
            }
        }
        if !w.rotated {
            out.push(Act::Rotate);
        }
        if !w.deleted {
            out.push(Act::DeleteSlot);
        }
        if !w.stopped {
            out.push(Act::StopA);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::OpenCall(i) => {
                let (server, edge_has) = Self::call_spec(i);
                let codec = if server == Server::A && w.slot.is_some() {
                    Some(Codec::Encrypted { epoch: w.epoch, key_id: w.slot.unwrap() })
                } else if edge_has {
                    let id = w.next_key_id;
                    w.next_key_id += 1;
                    Some(Codec::Encrypted { epoch: w.epoch, key_id: id })
                } else {
                    None
                };
                w.calls[i] = CallStep::Opened(codec);
            }
            Act::RunCall(i) => {
                let (server, _) = Self::call_spec(i);
                let CallStep::Opened(maybe_codec) = w.calls[i].clone() else {
                    return None;
                };
                w.calls[i] = CallStep::Done;
                let Some(codec) = maybe_codec else {
                    return Some(w);
                };
                let ran = match w.leases.get(&server) {
                    None => codec.clone(),
                    Some(was) if *was == codec => codec.clone(),
                    Some(was) => match self.mode {
                        Mode::Real => match lease::keys(&codec, was) {
                            KeyDecision::Brought => codec.clone(),
                            KeyDecision::Other => {
                                w.broken = Some(format!("a call with the artifact's keys closed {server:?}'s lease"));
                                codec.clone()
                            }
                        },
                        Mode::MutantReference => {
                            w.broken = Some(format!("a call with the artifact's keys closed {server:?}'s lease"));
                            codec.clone()
                        }
                        Mode::MutantFirst => was.clone(),
                    },
                };
                w.leases.insert(server, ran.clone());
                let (Codec::Encrypted { key_id: brought, .. }, Codec::Encrypted { key_id: ran_key, .. }) = (codec, ran) else {
                    unreachable!();
                };
                if w.forgotten.contains(&ran_key) && !w.forgotten.contains(&brought) {
                    w.broken = Some(format!("{server:?}'s lease ran a call under forgotten keys"));
                }
            }
            Act::Rotate => {
                w.rotated = true;
                w.epoch += 1;
                if let Some(old) = w.slot {
                    w.forgotten.insert(old);
                    let id = w.next_key_id;
                    w.next_key_id += 1;
                    w.slot = Some(id);
                }
            }
            Act::DeleteSlot => {
                w.deleted = true;
                if let Some(old) = w.slot.take() {
                    w.forgotten.insert(old);
                }
            }
            Act::StopA => {
                w.stopped = true;
                w.leases.remove(&Server::A);
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("keys invariants hold", |_, w: &World| w.broken.is_none())]
    }
}

#[test]
fn keys_check_passes_and_kills_mutants() {
    let real = KeysModel { mode: Mode::Real }.checker().spawn_bfs().join();
    println!("keys real: {} states", real.unique_state_count());
    real.assert_properties();

    let ref_mut = KeysModel { mode: Mode::MutantReference }.checker().spawn_bfs().join();
    assert!(ref_mut.discovery("keys invariants hold").is_some(), "reference mutant must be killed");

    let first_mut = KeysModel { mode: Mode::MutantFirst }.checker().spawn_bfs().join();
    assert!(first_mut.discovery("keys invariants hold").is_some(), "first mutant must be killed");
}
