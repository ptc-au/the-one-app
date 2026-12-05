//! A database's log and lease, checked in every interleaving: `cargo test -p runtime --test database_lease`.
//!
//! Two servers run `lease.rs`'s own machines, as `storage.rs` does, against a model of the bucket; only the bucket and
//! the copies are modelled (a write is a number, a database the list of writes in it). The outside world is the
//! opponent: any server may decide the other didn't answer and take the lease over (as one cut off from it does,
//! however wrongly), the bucket may lose a call or its answer (a write whose answer it lost landing at any later
//! step), a server may crash at any step and start again, or stop
//! and hand the lease on, or stop as its next build takes over by the same key, and the holder keeps snapshots, which
//! removes old entries, while others read the log. In every run:
//! - a holder's copy, and every kept copy and snapshot, is the database as the log has it at its entry;
//! - nothing answered as logged is lost: the newest snapshot and the entries after it are the log;
//! - no read is answered older than what its caller has seen (`_meta.session`);
//! - a server that opens the database holds it from no earlier than the log's end as it began reading it.
use runtime::database::lease::{
    Answer, Check, Checked, Compact, Entry, Look, Looked, Machine, Next, Op, Seen, Write, Wrote, answers,
};
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;

type V = u8;

#[derive(Clone, Debug, PartialEq, Eq, Hash, Default)]
struct Bucket {
    log: BTreeMap<u64, Entry<V>>,
    snapshots: BTreeMap<u64, Vec<V>>,
    floor: u64,
}

/// What a server is in the middle of: one machine at a time, waiting on `Server::op`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Doing {
    Idle,
    Opening(Look<V>),
    Writing(Write, V),
    /// A read whose caller has seen entry `seen`.
    Reading(Check, u64),
    /// Writing the entry after the last it read, naming itself, as its holder didn't answer.
    TakingOver(Write),
    Compacting(Compact),
    HandingOn(Write),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Server {
    up: bool,
    /// Holding the lease: the entry its copy is at, and the copy.
    held: Option<(u64, Vec<V>)>,
    /// Following another: the entry it last read.
    following: Option<u64>,
    /// The copy kept on its disk as it stopped.
    kept: Option<(u64, Vec<V>)>,
    /// The copy restored from a snapshot while opening.
    restored: Vec<V>,
    /// The log's end as it began opening.
    opening_at: u64,
    doing: Doing,
    op: Option<Op<V>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct World {
    bucket: Bucket,
    servers: Vec<Server>,
    /// Each entry as first written: what the log is, whatever's removed from the bucket after.
    history: BTreeMap<u64, Entry<V>>,
    /// Each write answered as logged, at its entry.
    acked: Vec<(u64, V)>,
    /// The newest entry any caller was answered as of: what a caller may say it has seen.
    seen: u64,
    stale_read: bool,
    /// A write whose answer was lost, which may still land, at any later step (`r2-ambiguous-write`).
    in_flight: Option<(u64, Entry<V>)>,
    /// A server opened the database as of an entry before the log's end as it began.
    held_behind: bool,
    writes: u8,
    reads: u8,
    snapshots: u8,
    takeovers: u8,
    losses: u8,
    crashes: u8,
    stops: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Act {
    Perform(usize),
    /// The bucket loses the call's answer; a write may still land later (`true`).
    Lose(usize, bool),
    /// The write whose answer was lost lands.
    Land,
    Crash(usize),
    /// Stops cleanly: hands the lease on, or (`true`) its next build takes over by the same key.
    Stop(usize, bool),
    Start(usize),
    Transact(usize),
    Read(usize),
    Snapshot(usize),
    TakeOver(usize),
}

struct LeaseModel {
    writes: u8,
    reads: u8,
    snapshots: u8,
    takeovers: u8,
    losses: u8,
    crashes: u8,
    stops: u8,
}

fn name(i: usize) -> String {
    format!("h{}", i + 1)
}

/// The database as the log has it at entry `number`.
fn database(history: &BTreeMap<u64, Entry<V>>, number: u64) -> Vec<V> {
    history.range(..=number).filter_map(|(_, e)| e.write).collect()
}

impl World {
    /// Makes server `i`'s call against the bucket, as `storage.rs`'s `perform` does against the real one.
    fn perform(&mut self, i: usize, op: Op<V>) -> Answer<V> {
        let (b, s) = (&mut self.bucket, &mut self.servers[i]);
        match op {
            Op::Snapshots => Answer::Numbers(b.snapshots.keys().copied().collect()),
            Op::Logs => Answer::Numbers(b.log.keys().copied().collect()),
            Op::Read(n) => Answer::Entry(b.log.get(&n).cloned()),
            Op::Floor => Answer::Number(b.floor),
            Op::Write(n, entry) => {
                if b.log.contains_key(&n) {
                    return Answer::Exists;
                }
                self.history.entry(n).or_insert_with(|| entry.clone());
                b.log.insert(n, entry);
                Answer::Wrote
            }
            Op::Restore(0) => {
                s.restored = Vec::new();
                Answer::Done
            }
            Op::Restore(n) => match b.snapshots.get(&n) {
                Some(copy) => {
                    s.restored = copy.clone();
                    Answer::Done
                }
                None => Answer::Absent,
            },
            Op::Keep(n) => {
                let (at, copy) = s.held.clone().expect("a holder keeps its copy");
                assert_eq!(at, n, "a snapshot is of the copy at its entry");
                b.snapshots.insert(n, copy);
                Answer::Done
            }
            Op::RemoveSnapshot(n) => {
                b.snapshots.remove(&n);
                Answer::Done
            }
            Op::RaiseFloor(n) => {
                b.floor = b.floor.max(n);
                Answer::Number(b.floor)
            }
            Op::RemoveLog(n) => {
                b.log.remove(&n);
                Answer::Done
            }
        }
    }

    fn begin(&mut self, i: usize, doing: Doing, op: Op<V>) {
        self.servers[i].doing = doing;
        self.servers[i].op = Some(op);
    }

    /// Opens the database, as the next call does once a server lost it or started.
    fn open(&mut self, i: usize) {
        let kept = self.servers[i].kept.as_ref().map(|k| k.0);
        let (look, op) = Look::new(name(i), true, kept);
        self.servers[i].held = None;
        self.servers[i].following = None;
        self.servers[i].opening_at = self.history.keys().max().copied().unwrap_or(0);
        self.begin(i, Doing::Opening(look), op);
    }

    /// Hands server `i`'s machine the answer to its call.
    fn answer(&mut self, i: usize, answer: Answer<V>) {
        let s = &mut self.servers[i];
        s.op = None;
        let doing = std::mem::replace(&mut s.doing, Doing::Idle);
        match doing {
            Doing::Idle => unreachable!("an answer with no call"),
            Doing::Opening(mut look) => match look.step(answer) {
                Next::Call(op) => self.begin(i, Doing::Opening(look), op),
                Next::Done(Looked::Hold { kept, entries, number }) => {
                    let s = &mut self.servers[i];
                    let mut copy =
                        if kept { s.kept.take().expect("a kept copy").1 } else { std::mem::take(&mut s.restored) };
                    if !kept {
                        s.kept = None;
                    }
                    copy.extend(entries.iter().filter_map(|e| e.write));
                    s.held = Some((number, copy));
                    self.held_behind |= number < s.opening_at;
                }
                Next::Done(Looked::Follow { number, .. }) => self.servers[i].following = Some(number),
                // Nothing changed here: the next call opens it again.
                Next::Done(Looked::Unreached) => self.open(i),
            },
            Doing::Writing(mut write, v) => match write.step(answer) {
                Next::Call(op) => self.begin(i, Doing::Writing(write, v), op),
                Next::Done(Wrote::Logged) => {
                    let (number, copy) = self.servers[i].held.as_mut().expect("holding while writing");
                    *number += 1;
                    copy.push(v);
                    let number = *number;
                    self.acked.push((number, v));
                    self.seen = self.seen.max(number);
                }
                Next::Done(Wrote::Lost | Wrote::Unreached) => self.open(i),
            },
            Doing::Reading(mut check, seen) => match check.step(answer) {
                Next::Call(op) => self.begin(i, Doing::Reading(check, seen), op),
                Next::Done(Checked::Current) => self.answered(i, seen),
                Next::Done(Checked::Lost) => self.open(i),
                Next::Done(Checked::Unreached) => {}
            },
            Doing::TakingOver(mut take) => match take.step(answer) {
                Next::Call(op) => self.begin(i, Doing::TakingOver(take), op),
                Next::Done(_) => self.open(i),
            },
            Doing::Compacting(mut compact) => {
                if let Next::Call(op) = compact.step(answer) {
                    self.begin(i, Doing::Compacting(compact), op);
                }
            }
            Doing::HandingOn(mut write) => match write.step(answer) {
                Next::Call(op) => self.begin(i, Doing::HandingOn(write), op),
                Next::Done(_) => self.servers[i].up = false,
            },
        }
    }

    fn answered(&mut self, i: usize, seen: u64) {
        let number = self.servers[i].held.as_ref().expect("holding while reading").0;
        self.stale_read |= number < seen;
        self.seen = self.seen.max(number);
    }
}

impl Model for LeaseModel {
    type State = World;
    type Action = Act;

    /// h1 holds the lease from entry 1, its copy kept as it was; h2 follows it, having read entry 1.
    fn init_states(&self) -> Vec<World> {
        let mut log = BTreeMap::new();
        log.insert(1, Entry::lease(Some(name(0))));
        let server = |held, following| Server {
            up: true,
            held,
            following,
            kept: None,
            restored: Vec::new(),
            opening_at: 0,
            doing: Doing::Idle,
            op: None,
        };
        vec![World {
            bucket: Bucket { log: log.clone(), ..Bucket::default() },
            servers: vec![server(Some((1, Vec::new())), None), server(None, Some(1))],
            history: log,
            acked: Vec::new(),
            seen: 1,
            stale_read: false,
            in_flight: None,
            held_behind: false,
            writes: self.writes,
            reads: self.reads,
            snapshots: self.snapshots,
            takeovers: self.takeovers,
            losses: self.losses,
            crashes: self.crashes,
            stops: self.stops,
        }]
    }

    fn actions(&self, w: &World, out: &mut Vec<Act>) {
        for (i, s) in w.servers.iter().enumerate() {
            if !s.up {
                out.push(Act::Start(i));
                continue;
            }
            if let Some(op) = &s.op {
                out.push(Act::Perform(i));
                if w.losses > 0 {
                    out.push(Act::Lose(i, false));
                    if matches!(op, Op::Write(..)) && w.in_flight.is_none() {
                        out.push(Act::Lose(i, true));
                    }
                }
            }
        }
        if w.in_flight.is_some() {
            out.push(Act::Land);
        }
        for (i, s) in w.servers.iter().enumerate() {
            if !s.up {
                continue;
            }
            if w.crashes > 0 {
                out.push(Act::Crash(i));
            }
            if s.doing != Doing::Idle {
                continue;
            }
            if s.held.is_some() {
                if w.writes > 0 {
                    out.push(Act::Transact(i));
                }
                if w.reads > 0 {
                    out.push(Act::Read(i));
                }
                if w.snapshots > 0 {
                    out.push(Act::Snapshot(i));
                }
                if w.stops > 0 {
                    out.push(Act::Stop(i, false));
                    out.push(Act::Stop(i, true));
                }
            }
            if s.following.is_some() && w.takeovers > 0 {
                out.push(Act::TakeOver(i));
            }
        }
    }

    fn next_state(&self, w: &World, act: Act) -> Option<World> {
        let mut w = w.clone();
        match act {
            Act::Perform(i) => {
                let op = w.servers[i].op.clone()?;
                let answer = w.perform(i, op);
                w.answer(i, answer);
            }
            Act::Lose(i, lands) => {
                w.losses -= 1;
                if let (true, Some(Op::Write(n, entry))) = (lands, w.servers[i].op.clone()) {
                    w.in_flight = Some((n, entry));
                }
                w.answer(i, Answer::Unreached);
            }
            Act::Land => {
                let (n, entry) = w.in_flight.take()?;
                w.perform(0, Op::Write(n, entry));
            }
            Act::Crash(i) => {
                w.crashes -= 1;
                let s = &mut w.servers[i];
                *s = Server {
                    up: false,
                    held: None,
                    following: None,
                    restored: Vec::new(),
                    doing: Doing::Idle,
                    op: None,
                    ..s.clone()
                };
            }
            Act::Stop(i, returning) => {
                w.stops -= 1;
                let s = &mut w.servers[i];
                let (number, copy) = s.held.take()?;
                s.kept = Some((number, copy));
                if returning {
                    s.up = false;
                } else {
                    let (write, op) = Write::new(number + 1, Entry::lease(None));
                    w.begin(i, Doing::HandingOn(write), op);
                }
            }
            Act::Start(i) => {
                w.servers[i].up = true;
                w.open(i);
            }
            Act::Transact(i) => {
                w.writes -= 1;
                let v = self.writes - w.writes;
                let number = w.servers[i].held.as_ref()?.0;
                let (write, op) = Write::new(number + 1, Entry { server: Some(name(i)), write: Some(v) });
                w.begin(i, Doing::Writing(write, v), op);
            }
            Act::Read(i) => {
                w.reads -= 1;
                let number = w.servers[i].held.as_ref()?.0;
                if answers(number, Seen::AtLeast(w.seen)) {
                    let seen = w.seen;
                    w.answered(i, seen);
                } else {
                    let (check, op) = Check::new(number);
                    let seen = w.seen;
                    w.begin(i, Doing::Reading(check, seen), op);
                }
            }
            Act::Snapshot(i) => {
                w.snapshots -= 1;
                let (compact, op) = Compact::new(w.servers[i].held.as_ref()?.0);
                w.begin(i, Doing::Compacting(compact), op);
            }
            Act::TakeOver(i) => {
                w.takeovers -= 1;
                let number = w.servers[i].following?;
                let (take, op) = Write::new(number + 1, Entry::lease(Some(name(i))));
                w.begin(i, Doing::TakingOver(take), op);
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("a copy is the database as the log has it", |_, w: &World| {
                w.servers.iter().all(|s| {
                    [&s.held, &s.kept].into_iter().flatten().all(|(n, copy)| *copy == database(&w.history, *n))
                }) && w.bucket.snapshots.iter().all(|(n, copy)| *copy == database(&w.history, *n))
            }),
            Property::always("nothing answered as logged is lost", |_, w: &World| {
                let newest = w.bucket.snapshots.keys().max().copied().unwrap_or(0);
                let end = w.history.keys().max().copied().unwrap_or(0);
                w.acked.iter().all(|(n, v)| w.history[n].write == Some(*v))
                    && (newest + 1..=end).all(|n| w.bucket.log.get(&n) == w.history.get(&n))
            }),
            Property::always("no read is older than its caller has seen", |_, w: &World| !w.stale_read),
            Property::always("a server opening holds from the log's end", |_, w: &World| !w.held_behind),
            Property::sometimes("a server takes the lease over and logs a write", |_, w: &World| {
                w.acked.iter().any(|(n, _)| w.history[n].server.as_deref() == Some("h2"))
            }),
        ]
    }
}

fn check(name: &str, model: LeaseModel) {
    let started = std::time::Instant::now();
    let checker = model.checker().threads(4).spawn_bfs().join();
    println!("{name}: {} states in {:?}", checker.unique_state_count(), started.elapsed());
    checker.assert_properties();
}

/// h1 writes and reads as h2 takes the lease over, with the bucket losing a call or its answer: two servers that
/// each think they hold it, and the conditional write racing it.
#[test]
fn takeover_races_writes() {
    check("takeover", LeaseModel { writes: 3, reads: 2, snapshots: 0, takeovers: 2, losses: 1, crashes: 0, stops: 0 });
}

/// A server crashing at any step, mid-write among them, and starting again, as the other takes over.
#[test]
fn crash_mid_write() {
    check("crash", LeaseModel { writes: 2, reads: 1, snapshots: 0, takeovers: 1, losses: 1, crashes: 1, stops: 0 });
}

/// h1 stopping, handing the lease on or not as its next build returns, racing h2 taking it over.
#[test]
fn handover_races_takeover() {
    check("handover", LeaseModel { writes: 2, reads: 1, snapshots: 0, takeovers: 1, losses: 1, crashes: 0, stops: 2 });
}

/// Snapshots removing old entries (three, so the floor rises) as the other server, cut off, takes over, writes
/// late, and opens from the log, and a server stops and opens again from its kept copy.
#[test]
fn compaction_races_readers() {
    check(
        "compaction",
        LeaseModel { writes: 3, reads: 1, snapshots: 3, takeovers: 1, losses: 0, crashes: 1, stops: 1 },
    );
}

#[path = "../../../tooling/explore/pure.rs"]
mod pure;

/// The machines decide with no I/O of their own, so a check can make every call for them.
#[test]
fn database_decisions_do_no_io() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/database"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}
