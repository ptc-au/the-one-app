//! A task's record and an event's outbox, checked in every interleaving: `cargo test -p runtime --test tasks_events`.
//!
//! Part A: a task ends once. Its run answering, a cancel, and the server found to have stopped each end its record by
//! `serve::tasks::end` in a transaction of the bucket's (a conditional write), in any order and each twice: whichever
//! comes first is the task's end, and a record that's final never changes.
//!
//! Part B: an event's hook is told at least once. Two servers claim and tell what's due (`events::retry`, `wait`,
//! `alarm` decide when), a hook raises or a server stops after it claimed, and the database's alarm, set in each
//! transaction, tries again: a row is deleted only once its hook answered, and none is left with no alarm.
use runtime::serve::{events, tasks};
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

// ---------------------------------------------------------------------------
// Part B: a hook is told at least once
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Server {
    Idle,
    /// Claimed the row at `at` seconds; what it read had `tries` before.
    Claimed {
        tries: usize,
    },
    Told {
        tries: usize,
        raised: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Outbox {
    now: i64,
    /// The hook's row, `(tries, due)`, while there is one.
    row: Option<(usize, i64)>,
    alarm: Option<i64>,
    servers: [Server; 2],
    /// How many times the hook answered.
    told: u8,
    raises_left: u8,
    stops_left: u8,
    emitted: bool,
}

struct Hooks;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    Emit,
    Claim(usize),
    Tell(usize, bool),
    Ack(usize),
    Stop(usize),
    Ring,
}

const CLAIMED: i64 = 60;

fn next_alarm(row: Option<(usize, i64)>, now: i64) -> Option<i64> {
    events::alarm(row.map(|(_, due)| due), now)
}

impl Model for Hooks {
    type State = Outbox;
    type Action = Act;

    fn init_states(&self) -> Vec<Outbox> {
        vec![Outbox {
            now: 0,
            row: None,
            alarm: None,
            servers: [Server::Idle, Server::Idle],
            told: 0,
            raises_left: 2,
            stops_left: 1,
            emitted: false,
        }]
    }

    fn actions(&self, o: &Outbox, out: &mut Vec<Act>) {
        if !o.emitted {
            out.push(Act::Emit);
        }
        for (i, s) in o.servers.iter().enumerate() {
            match s {
                // The server that emitted tries at once (`redeliver` right after the transaction), and the alarm's
                // tries wherever the row is due.
                Server::Idle if o.row.is_some_and(|(_, due)| due <= o.now) => out.push(Act::Claim(i)),
                Server::Claimed { .. } => {
                    out.push(Act::Tell(i, false));
                    if o.raises_left > 0 {
                        out.push(Act::Tell(i, true));
                    }
                    if o.stops_left > 0 {
                        out.push(Act::Stop(i));
                    }
                }
                Server::Told { .. } => {
                    out.push(Act::Ack(i));
                    if o.stops_left > 0 {
                        out.push(Act::Stop(i));
                    }
                }
                _ => {}
            }
        }
        if let Some(alarm) = o.alarm
            && o.now < alarm
        {
            out.push(Act::Ring);
        }
    }

    fn next_state(&self, o: &Outbox, act: Act) -> Option<Outbox> {
        let mut n = o.clone();
        match act {
            Act::Emit => {
                n.emitted = true;
                n.row = Some((0, n.now));
                n.alarm = next_alarm(n.row, n.now);
            }
            Act::Claim(i) => {
                let (tries, _) = n.row?;
                // Left to this server for a while, in the transaction that read it.
                n.row = Some((tries, n.now + CLAIMED));
                n.alarm = next_alarm(n.row, n.now);
                n.servers[i] = Server::Claimed { tries };
            }
            Act::Tell(i, raise) => {
                let Server::Claimed { tries } = n.servers[i] else { return None };
                if !raise {
                    n.told += 1;
                } else {
                    n.raises_left -= 1;
                }
                n.servers[i] = Server::Told { tries, raised: raise };
            }
            Act::Ack(i) => {
                let Server::Told { tries, raised } = n.servers[i] else { return None };
                // The outcome is kept by a transaction that only changes the row it claimed, and a row another
                // server already deleted is left deleted.
                if let Some(_) = n.row {
                    n.row = if raised { Some((tries + 1, n.now + events::wait(tries))) } else { None };
                }
                n.alarm = next_alarm(n.row, n.now);
                n.servers[i] = Server::Idle;
            }
            Act::Stop(i) => {
                n.stops_left -= 1;
                n.servers[i] = Server::Idle;
            }
            Act::Ring => n.now = n.alarm?,
        }
        Some(n)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            // A row goes only once its hook answered.
            Property::always("a row is kept until its hook answered", |_, o: &Outbox| {
                o.row.is_some() || !o.emitted || o.told >= 1
            }),
            // However a server stopped or a hook raised, a row that's there has an alarm to try it again.
            Property::always("a row is never left with no alarm", |_, o: &Outbox| o.row.is_none() || o.alarm.is_some()),
            Property::sometimes("a hook that raised is told again", |_, o: &Outbox| o.told >= 1 && o.raises_left < 2),
            Property::sometimes("a server that stopped is made up for", |_, o: &Outbox| {
                o.told >= 1 && o.stops_left == 0
            }),
            // Where nothing more can happen, it was told.
            Property::eventually("it is told", |_, o: &Outbox| o.emitted && o.row.is_none() && o.told >= 1),
        ]
    }
}

#[test]
fn a_hook_is_told_at_least_once() {
    Hooks.checker().spawn_bfs().join().assert_properties();
}

#[test]
fn retries_are_the_documented_waits() {
    assert_eq!((events::wait(0), events::wait(1), events::wait(2), events::wait(9)), (60, 300, 1_800, 1_800));
    assert_eq!((events::retry(0), events::retry(2), events::retry(3)), (Some(60), Some(1_800), None));
}

#[test]
fn cursors_say_what_has_gone() {
    assert!(!events::truncated(None, 5, Some(1)));
    assert!(events::truncated(Some(2), 9, Some(5)));
    assert!(!events::truncated(Some(4), 9, Some(5)));
    assert!(events::truncated(Some(3), 9, None));
    assert!(!events::truncated(Some(9), 9, None));
}
