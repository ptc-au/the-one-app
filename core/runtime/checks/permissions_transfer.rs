//! Stateright model check for Permissions artifact transfers (`core/runtime/src/serve/permissions.rs`):
//! verifies that a transfer (`transfer` to a group Alice owns, or `accept` by Bob) cut short at any step by a server
//! crash or lost bucket/hook call finishes whole when asked again, with all blobs moved, tuples updated, `moved`
//! pointing to the new name, `permissions.transferred` heard, and `moving` cleared.
//!
//! Run: `cargo test -p runtime --test permissions_transfer`
use runtime::actor::{ActorHost, ActorId};
use runtime::database::bucket::{BucketStore, Codec, List, Listed, Page, WriteStatus};
use runtime::database::lease::Seen;
use runtime::serve::permissions::{
    SCHEMA, group_slug, in_db, may, member, move_tuples_tx, moved_candidates, rename_tx, renamed_to, up, users_with,
};
use serde_json::json;
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct MemBucket(Mutex<(u64, BTreeMap<String, (Vec<u8>, String)>)>);

impl BucketStore for MemBucket {
    fn read(&self, key: &str) -> anyhow::Result<Option<(Vec<u8>, String)>> {
        Ok(self.0.lock().unwrap().1.get(key).cloned())
    }
    fn write_if_absent(&self, key: &str, data: &[u8]) -> anyhow::Result<WriteStatus> {
        let mut g = self.0.lock().unwrap();
        if g.1.contains_key(key) {
            return Ok(WriteStatus::Exists);
        }
        g.0 += 1;
        let tag = format!("\"{}\"", g.0);
        g.1.insert(key.to_string(), (data.to_vec(), tag));
        Ok(WriteStatus::Ok)
    }
    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> anyhow::Result<WriteStatus> {
        let mut g = self.0.lock().unwrap();
        let cur = g.1.get(key).map(|(_, t)| t.as_str());
        if cur != etag {
            return Ok(WriteStatus::Exists);
        }
        g.0 += 1;
        let tag = format!("\"{}\"", g.0);
        g.1.insert(key.to_string(), (data.to_vec(), tag));
        Ok(WriteStatus::Ok)
    }
    fn write(&self, key: &str, data: &[u8]) -> anyhow::Result<()> {
        let mut g = self.0.lock().unwrap();
        g.0 += 1;
        let tag = format!("\"{}\"", g.0);
        g.1.insert(key.to_string(), (data.to_vec(), tag));
        Ok(())
    }
    fn page(&self, list: &List) -> anyhow::Result<Page> {
        let g = self.0.lock().unwrap();
        let objects = g
            .1
            .iter()
            .filter(|(k, _)| k.starts_with(&list.prefix))
            .map(|(k, (b, t))| Listed { key: k.clone(), etag: t.clone(), size: b.len() as u64 })
            .collect();
        Ok(Page { objects, prefixes: vec![], cursor: None })
    }
    fn remove(&self, key: &str) -> anyhow::Result<()> {
        self.0.lock().unwrap().1.remove(key);
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Kind {
    /// Alice moves her own note to her group `groups/smiths` (immediate move).
    ToOwnGroup,
    /// Bob accepts a waiting transfer from Alice to `users/bob`.
    BobAccepts,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Step {
    Idle,
    /// Marked in `moving` table; ready to copy blobs (`0..2`).
    CopyBlob(usize),
    /// Copied all blobs; ready to delete old blobs (`0..2`).
    DeleteOldBlob(usize),
    /// All blobs moved; ready to update `tuples`, `moved`, `transfers`.
    MoveTuples,
    /// Tuples updated; ready to call `permissions.transferred` hook.
    CallHook,
    /// Hook heard; ready to clear `moving`.
    ClearMoving,
    /// Move finished whole.
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    kind: Kind,
    old_blobs: [bool; 2],
    new_blobs: [bool; 2],
    transfer_waiting: bool,
    moving_row: bool,
    tuples_moved: bool,
    moved_record: bool,
    hook_heard: bool,
    step: Step,
    crashes: u8,
    losses: u8,
    retried: bool,
    refused: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Act {
    Start,
    Advance,
    LoseCall,
    Crash,
    RetryClean,
}

struct TransferModel {
    kind: Kind,
    crashes: u8,
    losses: u8,
}

impl Model for TransferModel {
    type State = World;
    type Action = Act;

    fn init_states(&self) -> Vec<World> {
        vec![World {
            kind: self.kind,
            old_blobs: [true, true],
            new_blobs: [false, false],
            transfer_waiting: self.kind == Kind::BobAccepts,
            moving_row: false,
            tuples_moved: false,
            moved_record: false,
            hook_heard: false,
            step: Step::Idle,
            crashes: self.crashes,
            losses: self.losses,
            retried: false,
            refused: false,
        }]
    }

    fn actions(&self, w: &World, actions: &mut Vec<Act>) {
        if w.refused || w.step == Step::Done {
            return;
        }
        match w.step {
            Step::Idle => {
                if !w.retried {
                    actions.push(Act::Start);
                } else {
                    actions.push(Act::RetryClean);
                }
            }
            _ => {
                actions.push(Act::Advance);
                if !w.retried {
                    if w.crashes > 0 {
                        actions.push(Act::Crash);
                    }
                    if w.losses > 0 && matches!(w.step, Step::CopyBlob(_) | Step::DeleteOldBlob(_) | Step::CallHook) {
                        actions.push(Act::LoseCall);
                    }
                }
            }
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut n = w.clone();
        match act {
            Act::Start | Act::RetryClean => {
                if act == Act::RetryClean {
                    n.crashes = 0;
                    n.losses = 0;
                }
                // Check preconditions as `transfer` / `accept` do: if `moving_row` is set, resume bypasses `movable`.
                if !n.moving_row {
                    if n.kind == Kind::BobAccepts && !n.transfer_waiting {
                        n.refused = true;
                        return Some(n);
                    }
                    if n.moved_record || !n.old_blobs.iter().any(|&b| b) || n.new_blobs.iter().any(|&b| b) {
                        n.refused = true;
                        return Some(n);
                    }
                    n.moving_row = true;
                }
                n.step = Step::CopyBlob(0);
            }
            Act::Crash => {
                n.crashes -= 1;
                n.retried = true;
                n.step = Step::Idle;
            }
            Act::LoseCall => {
                n.losses -= 1;
                n.retried = true;
                n.step = Step::Idle;
            }
            Act::Advance => match n.step {
                Step::CopyBlob(i) => {
                    // `bindings::moved` writes if absent or identical: idempotent on retry.
                    if n.old_blobs[i] {
                        n.new_blobs[i] = true;
                    }
                    n.step = if i + 1 < 2 { Step::CopyBlob(i + 1) } else { Step::DeleteOldBlob(0) };
                }
                Step::DeleteOldBlob(i) => {
                    n.old_blobs[i] = false;
                    n.step = if i + 1 < 2 { Step::DeleteOldBlob(i + 1) } else { Step::MoveTuples };
                }
                Step::MoveTuples => {
                    n.tuples_moved = true;
                    n.moved_record = true;
                    n.transfer_waiting = false;
                    n.step = Step::CallHook;
                }
                Step::CallHook => {
                    n.hook_heard = true;
                    n.step = Step::ClearMoving;
                }
                Step::ClearMoving => {
                    n.moving_row = false;
                    n.step = Step::Done;
                }
                Step::Idle | Step::Done => return None,
            },
        }
        Some(n)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("no retry is ever refused", |_, w: &World| !w.refused),
            Property::always("every completed move is whole", |_, w: &World| {
                if w.step != Step::Done {
                    return true;
                }
                w.old_blobs == [false, false]
                    && w.new_blobs == [true, true]
                    && w.tuples_moved
                    && w.moved_record
                    && !w.transfer_waiting
                    && w.hook_heard
                    && !w.moving_row
            }),
            Property::always("blobs are never lost partway", |_, w: &World| {
                (0..2).all(|i| w.old_blobs[i] || w.new_blobs[i])
            }),
            Property::sometimes("transfer completes after crash and retry", |_, w: &World| {
                w.step == Step::Done && w.retried
            }),
        ]
    }
}

#[test]
fn transfer_to_own_group_survives_crash_and_loss() {
    let checker = TransferModel { kind: Kind::ToOwnGroup, crashes: 1, losses: 1 }.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 20);
}

#[test]
fn bob_accepts_transfer_survives_crash_and_loss() {
    let checker = TransferModel { kind: Kind::BobAccepts, crashes: 1, losses: 1 }.checker().spawn_bfs().join();
    checker.assert_properties();
    assert!(checker.unique_state_count() > 20);
}

#[test]
fn permissions_sql_graph_and_move_tuples_work() {
    let dir = std::env::temp_dir().join(format!("one-perm-check-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let bucket = Arc::new(MemBucket::default());
    let actors = ActorHost::new("s1", &dir, bucket, false);

    // Seed tuples: alice owns network, makes group smiths, adds bob to smiths, shares note with carol.
    let note = "users/alice/made/notes/7";
    let moved_to = renamed_to(note, "groups/smiths").unwrap();
    assert_eq!(moved_to, "groups/smiths/made/notes/7");
    assert_eq!(up(note), vec![note, "users/alice/made/notes", "users/alice/made", "users/alice", "network"]);
    assert_eq!(group_slug("Wiśniewski", &[1, 2, 3, 4, 5]), "wisniewski");
    assert_eq!(group_slug("The Smiths", &[1, 2, 3, 4, 5]), "the-smiths");

    in_db(&actors, |tx| {
        tx.exec("insert into tuples (artifact, relation, who) values ('network', 'owner', 'users/alice')", &[], false)?;
        tx.exec("insert into tuples (artifact, relation, who) values ('groups/smiths', 'owner', 'users/alice')", &[], false)?;
        tx.exec("insert into tuples (artifact, relation, who) values ('groups/smiths', 'member', 'users/alice')", &[], false)?;
        tx.exec("insert into tuples (artifact, relation, who) values ('groups/smiths', 'member', 'users/bob')", &[], false)?;
        tx.exec("insert into tuples (artifact, relation, who) values (?, 'viewer', 'users/carol')", &[json!(note)], false)?;

        assert!(may(tx, "users/alice", "owner", note)?);
        assert!(may(tx, "users/carol", "viewer", note)?);
        assert!(!may(tx, "users/carol", "editor", note)?);
        assert!(!may(tx, "users/bob", "viewer", note)?);
        assert!(member(tx, "users/bob", "groups/smiths")?);
        assert!(member(tx, "users/bob", "network")?);

        // Move note to groups/smiths (twice, to prove idempotency on retry).
        move_tuples_tx(tx, note, "groups/smiths", &moved_to)?;
        move_tuples_tx(tx, note, "groups/smiths", &moved_to)?;

        assert!(may(tx, "users/bob", "viewer", &moved_to)?);
        assert!(may(tx, "users/carol", "viewer", &moved_to)?);
        assert!(may(tx, "users/alice", "owner", &moved_to)?);
        assert_eq!(moved_candidates(tx, note)?, vec![(note.to_string(), moved_to.clone())]);
        assert!(users_with(tx, &moved_to, "viewer")?.contains(&"users/carol".to_string()));

        // Rename carol -> caroline.
        rename_tx(tx, "users/carol", "users/caroline")?;
        assert!(!may(tx, "users/carol", "viewer", &moved_to)?);
        assert!(may(tx, "users/caroline", "viewer", &moved_to)?);
        Ok(())
    })
    .unwrap();

    // Verify MemBucket + ActorHost persisted with SCHEMA.
    let id = ActorId::new("permissions", "network");
    let (count, _) = actors
        .call(&id, &Codec::Plain, &SCHEMA, Seen::Any, |tx| {
            Ok(tx.exec("select count(*) as n from tuples", &[], true)?[0]["n"].as_i64().unwrap())
        })
        .unwrap();
    assert!(count >= 5);
    let _ = std::fs::remove_dir_all(&dir);
    let _ = BTreeMap::<String, String>::new();
}
