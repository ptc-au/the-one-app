//! Stateright model check for Soft Delete's purge and expiry lifecycle (`core/runtime/src/serve/soft_delete.rs`):
//! ports all 4 scenarios of `apps/soft-delete/checks/purge.ts` directly onto the real `move_item` transition table and
//! `changing_prefixes`, verifying that:
//! - a purge cut short at any step is carried on by the daily clock;
//! - a purging record with no `since` and partial blobs left, raced by two clocks at once, is carried on cleanly;
//! - a purging record whose blobs are already gone is carried on and its row removed;
//! - a purging record with a `since`, cut short, is carried on;
//! - `changing_prefixes` always covers every aside/moving prefix so Backups never captures a half-erased artifact.
//!
//! Run: `cargo test -p runtime --test soft_delete_purge`
use runtime::serve::soft_delete::{
    Event, FailHow, Item, STALE, changing_prefixes, move_item, purge_due, renamed_in,
};
use serde_json::json;
use stateright::{Checker, Model, Property};

const NOTE: &str = "users/alice/made/notes/7";
const ASIDE: &str = "users/alice/made/soft-delete/i1/0/";
const DAY: i64 = 25 * 3_600_000;

fn base_item(state: &str, since: Option<i64>) -> Item {
    Item {
        owner: "users/alice".into(),
        artifacts: vec![NOTE.into()],
        listings: None,
        app: None,
        title: "7".into(),
        by: "users/alice".into(),
        agent: false,
        at: 0,
        state: state.into(),
        moved: true,
        since,
        restored_as: None,
        why: None,
        retry: None,
        partly: None,
        erasing: None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum WorkerPhase {
    Idle,
    /// Claimed `purging`; ready to mark `erasing`.
    MarkErasing,
    /// Erasing blob `0..3`.
    EraseBlob(usize),
    /// Blobs gone; ready to mark `purged`.
    MarkPurged,
    /// Marked `purged`; ready to delete row.
    DeleteRow,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    row: Option<Item>,
    blobs: [bool; 3],
    now: i64,
    workers: Vec<WorkerPhase>,
    crashes: u8,
    days_left: u8,
    /// Whether the initial concurrent request(s) have been started.
    started: Vec<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Act {
    StartWorker(usize),
    StepWorker(usize),
    FailBlob(usize),
    CrashWorker(usize),
    NextDayExpire,
}

struct PurgeModel {
    initial_item: Item,
    initial_blobs: [bool; 3],
    workers: usize,
    crashes: u8,
    start_as_purge: bool,
}

impl PurgeModel {
    fn expire_action(item: &Item, now: i64) -> Option<Event> {
        let stale = now - STALE;
        let since = item.since.unwrap_or(0);
        match item.state.as_str() {
            "purged" => None,
            "purging" if since < stale => Some(Event::Resume(stale)),
            "deleted" if purge_due(item, now) => Some(Event::Purge),
            _ => None,
        }
    }
}

impl Model for PurgeModel {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            row: Some(self.initial_item.clone()),
            blobs: self.initial_blobs,
            now: 2 * STALE,
            workers: vec![WorkerPhase::Idle; self.workers],
            crashes: self.crashes,
            days_left: 3,
            started: vec![false; self.workers],
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Act>) {
        let any_active = w.workers.iter().any(|p| *p != WorkerPhase::Idle);
        for i in 0..w.workers.len() {
            if !w.started[i] && w.workers[i] == WorkerPhase::Idle {
                actions.push(Act::StartWorker(i));
            } else if w.workers[i] != WorkerPhase::Idle {
                actions.push(Act::StepWorker(i));
                if let WorkerPhase::EraseBlob(_) = w.workers[i] {
                    if w.crashes > 0 {
                        actions.push(Act::FailBlob(i));
                    }
                }
                if w.crashes > 0 {
                    actions.push(Act::CrashWorker(i));
                }
            }
        }
        // Once all initial workers are done/crashed, simulate the 3 later daily clock runs with no crashes.
        if !any_active && w.started.iter().all(|&s| s) && w.days_left > 0 {
            actions.push(Act::NextDayExpire);
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut n = w.clone();
        match act {
            Act::StartWorker(i) => {
                n.started[i] = true;
                let Some(ref item) = n.row else { return Some(n) };
                if item.state == "purged" {
                    n.workers[i] = WorkerPhase::DeleteRow;
                    return Some(n);
                }
                let ev = if self.start_as_purge && i == 0 {
                    Event::Purge
                } else {
                    match Self::expire_action(item, n.now) {
                        Some(ev) => ev,
                        None => return Some(n),
                    }
                };
                if let Ok(next) = move_item(Some(item), ev, n.now) {
                    n.row = Some(next);
                    n.workers[i] = WorkerPhase::MarkErasing;
                }
            }
            Act::StepWorker(i) => match n.workers[i] {
                WorkerPhase::MarkErasing => {
                    if let Ok(next) = move_item(n.row.as_ref(), Event::Erasing, n.now) {
                        n.row = Some(next);
                        n.workers[i] = WorkerPhase::EraseBlob(0);
                    } else {
                        n.workers[i] = WorkerPhase::Idle;
                    }
                }
                WorkerPhase::EraseBlob(b) => {
                    n.blobs[b] = false;
                    n.workers[i] = if b + 1 < 3 { WorkerPhase::EraseBlob(b + 1) } else { WorkerPhase::MarkPurged };
                }
                WorkerPhase::MarkPurged => {
                    if let Ok(next) = move_item(n.row.as_ref(), Event::Purged, n.now) {
                        n.row = Some(next);
                        n.workers[i] = WorkerPhase::DeleteRow;
                    } else {
                        n.workers[i] = WorkerPhase::Idle;
                    }
                }
                WorkerPhase::DeleteRow => {
                    n.row = None;
                    n.workers[i] = WorkerPhase::Idle;
                }
                WorkerPhase::Idle => return None,
            },
            Act::FailBlob(i) => {
                n.crashes -= 1;
                if let Ok(next) = move_item(n.row.as_ref(), Event::Fail { why: "busy".into(), how: FailHow::Partly }, n.now) {
                    n.row = Some(next);
                }
                n.workers[i] = WorkerPhase::Idle;
            }
            Act::CrashWorker(i) => {
                n.crashes -= 1;
                n.workers[i] = WorkerPhase::Idle;
            }
            Act::NextDayExpire => {
                n.days_left -= 1;
                n.now += DAY;
                // Run a clean expire pass on the next day.
                if let Some(ref item) = n.row {
                    if item.state == "purged" {
                        n.row = None;
                    } else if let Some(ev) = Self::expire_action(item, n.now) {
                        if let Ok(p) = move_item(Some(item), ev, n.now) {
                            let e = move_item(Some(&p), Event::Erasing, n.now).unwrap();
                            n.blobs = [false, false, false];
                            let _ = move_item(Some(&e), Event::Purged, n.now).unwrap();
                            n.row = None;
                        }
                    }
                }
            }
        }
        Some(n)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("after 3 later days, both row and blobs are gone", |_, w: &World| {
                let terminal =
                    w.workers.iter().all(|p| *p == WorkerPhase::Idle) && w.started.iter().all(|&s| s) && w.days_left == 0;
                if !terminal {
                    return true;
                }
                w.row.is_none() && w.blobs == [false, false, false]
            }),
            Property::always("changing_prefixes always covers aside while row exists", |_, w: &World| {
                if let Some(ref item) = w.row {
                    let prefixes = changing_prefixes(&[("i1".into(), item.clone())]);
                    prefixes.iter().any(|p| p == ASIDE)
                } else {
                    true
                }
            }),
            Property::always("a partly purged item can never be restored", |_, w: &World| {
                if let Some(ref item) = w.row
                    && item.partly == Some(true)
                {
                    move_item(Some(item), Event::Restore(Default::default()), w.now).is_err()
                } else {
                    true
                }
            }),
        ]
    }
}

#[test]
fn purge_cut_short_at_any_step_is_carried_on_by_clock() {
    let model = PurgeModel {
        initial_item: base_item("deleted", None),
        initial_blobs: [true, true, true],
        workers: 1,
        crashes: 1,
        start_as_purge: true,
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 15);
}

#[test]
fn purging_without_since_raced_by_two_clocks_completes() {
    let model = PurgeModel {
        initial_item: base_item("purging", None),
        initial_blobs: [true, true, false],
        workers: 2,
        crashes: 1,
        start_as_purge: false,
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 20);
}

#[test]
fn purging_with_blobs_already_gone_removes_row() {
    let model = PurgeModel {
        initial_item: base_item("purging", None),
        initial_blobs: [false, false, false],
        workers: 1,
        crashes: 1,
        start_as_purge: false,
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
}

#[test]
fn purging_with_since_cut_short_is_carried_on() {
    let model = PurgeModel {
        initial_item: base_item("purging", Some(0)),
        initial_blobs: [true, false, false],
        workers: 1,
        crashes: 1,
        start_as_purge: false,
    };
    let checker = model.checker().spawn_bfs().join();
    checker.assert_properties();
}

#[test]
fn renamed_in_rewrites_records() {
    let rec = json!({
        "owner": "users/alice",
        "artifacts": ["users/alice/made/notes/7"],
        "as": { "users/alice/made/notes/7": "users/alice/made/notes/7-2" },
        "by": "users/alice"
    });
    let next = renamed_in(rec, "users/alice", "users/alicia");
    assert_eq!(next["owner"], "users/alicia");
    assert_eq!(next["artifacts"][0], "users/alicia/made/notes/7");
    assert_eq!(next["as"]["users/alicia/made/notes/7"], "users/alicia/made/notes/7-2");
    assert_eq!(next["by"], "users/alicia");
}
