//! A task's record, checked in every interleaving: `cargo test -p runtime --test tasks_events`.
//!
//! Part A: a task ends once. Its run answering, a cancel, and the server found to have stopped each end its record by
//! `serve::tasks::end` in a transaction of the bucket's (a conditional write), in any order and each twice: whichever
//! comes first is the task's end, and a record that's final never changes.
use runtime::serve::tasks;
use serde_json::{Value, json};
use stateright::{Checker, Model, Property};

// ---------------------------------------------------------------------------
// Part A: a task ends once
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Ender {
    Answered,
    Cancelled,
    Lost,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Task {
    /// The record as kept, as JSON text, which `end` is applied to.
    record: String,
    /// Which ender has ended it so far, in order (the first is the task's), and how many times each was asked.
    ends: Vec<Ender>,
    asked: [u8; 3],
    /// Its status when it first was final.
    first: Option<String>,
}

struct Ends;

fn change(e: &Ender) -> Value {
    match e {
        Ender::Answered => json!({ "status": "completed", "result": { "content": [] } }),
        Ender::Cancelled => json!({ "status": "cancelled", "statusMessage": "It was cancelled." }),
        Ender::Lost => json!({ "status": "failed", "statusMessage": "Its server stopped" }),
    }
}

const ENDERS: [Ender; 3] = [Ender::Answered, Ender::Cancelled, Ender::Lost];

impl Model for Ends {
    type State = Task;
    type Action = usize;

    fn init_states(&self) -> Vec<Task> {
        let record = json!({ "status": "working", "createdAt": "2026-12-06T00:00:00Z", "ttlMs": null });
        vec![Task { record: record.to_string(), ends: vec![], asked: [0; 3], first: None }]
    }

    fn actions(&self, t: &Task, out: &mut Vec<usize>) {
        for i in 0..3 {
            if t.asked[i] < 2 {
                out.push(i);
            }
        }
    }

    fn next_state(&self, t: &Task, i: usize) -> Option<Task> {
        let mut next = t.clone();
        next.asked[i] += 1;
        let mut record: Value = serde_json::from_str(&t.record).unwrap();
        // The conditional write that keeps the record is atomic: it reads, applies `end` and writes.
        if tasks::end(&mut record, change(&ENDERS[i]), 1_800_000_000_000) {
            next.ends.push(ENDERS[i].clone());
        }
        next.record = record.to_string();
        if next.first.is_none() && tasks::is_final(&record) {
            next.first = record["status"].as_str().map(String::from);
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a final record is the first end's", |_, t: &Task| {
                let record: Value = serde_json::from_str(&t.record).unwrap();
                t.first.as_deref().is_none_or(|first| record["status"] == first)
            }),
            Property::always("only one ender ends it", |_, t: &Task| t.ends.len() <= 1),
            Property::always("it is final once any ender has run", |_, t: &Task| {
                t.asked.iter().all(|a| *a == 0) || tasks::is_final(&serde_json::from_str(&t.record).unwrap())
            }),
            Property::sometimes("it can complete", |_, t: &Task| t.first.as_deref() == Some("completed")),
            Property::sometimes("it can be cancelled", |_, t: &Task| t.first.as_deref() == Some("cancelled")),
            Property::sometimes("it can be lost", |_, t: &Task| t.first.as_deref() == Some("failed")),
        ]
    }
}

#[test]
fn a_task_ends_once() {
    Ends.checker().spawn_bfs().join().assert_properties();
}

