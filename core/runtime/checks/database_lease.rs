//! A database's lease, checked with Stateright (port of `apps/database/server/checks/lease.exs`).
//!
//! Covers every scenario from `lease.exs` with the bucket and other servers as opponents:
//! 1. Holder logs a write or hands on as another server takes over (all 48 `(why, takes, failed)` combinations).
//! 2. Session token / read-your-writes (`answers` + `caught_up`), killing the tokenless mutant.
//! 3. Two servers open a handed-on database concurrently -> never both hold.
//! 4. Server starting alone (`starting` -> `running`), killing `beside` and `before_running` mutants.
//! 5. Reopening from a kept local copy while another writes (`from`), killing the blind mutant.
//! 6. Holder stops with call in flight as its next build takes over (`returning`), peered & unpeered,
//!    killing `before` and `no_drain` mutants.
//! 7. Compaction raising `log/floor` before removing entries, with concurrent stale writer, backup restore,
//!    and slow reader, killing the floorless mutant.
//! 8. `pure::impure` check confirming `lease.rs`, `placement.rs`, `timers.rs` do no I/O.
use runtime::database::lease::{
    self, CaughtUp, EntryMeta, Found, NextEntry, ReadConsistency, ReadPlan, TakeWhy, Taken, Takes,
};
use runtime::database::placement;
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct BucketEntry {
    server: Option<String>,
    page: Option<&'static str>,
}

const ALL_WHYS: [TakeWhy; 6] = [
    TakeWhy::Unanswered,
    TakeWhy::Alone,
    TakeWhy::Relayed,
    TakeWhy::CannotRun,
    TakeWhy::Unready,
    TakeWhy::Unrun,
];
const ALL_TAKES: [Takes; 4] = [Takes::Yes, Takes::NotUp, Takes::NotActive, Takes::Stopping];

// ---------------------------------------------------------------------------
// Scenario 1: Holder logs write or hands on as another server takes over
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum H1Step {
    Idle,
    Done(bool), // true if conditional write of entry 2 succeeded
    Crashed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum H2Step {
    Idle,
    Read2(Option<BucketEntry>),
    Wrote(u64),
    Held(u64),
    Stopped,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct TakeoverWorld {
    log: BTreeMap<u64, BucketEntry>,
    h1: H1Step,
    h2: H2Step,
    crashes: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum TakeoverAct {
    H1Write,
    H1Crash,
    H2Read2,
    H2Take,
    H2Verify,
    H2Crash,
}

struct TakeoverModel {
    h1_writes_commit: bool,
    why: TakeWhy,
    takes: Takes,
    failed: bool,
}

impl Model for TakeoverModel {
    type State = TakeoverWorld;
    type Action = TakeoverAct;

    fn init_states(&self) -> Vec<TakeoverWorld> {
        let mut log = BTreeMap::new();
        log.insert(1, BucketEntry { server: Some("h1".into()), page: None });
        vec![TakeoverWorld { log, h1: H1Step::Idle, h2: H2Step::Idle, crashes: 1 }]
    }

    fn actions(&self, w: &TakeoverWorld, out: &mut Vec<TakeoverAct>) {
        if w.h1 == H1Step::Idle {
            out.push(TakeoverAct::H1Write);
            if w.crashes > 0 {
                out.push(TakeoverAct::H1Crash);
            }
        }
        match &w.h2 {
            H2Step::Idle => {
                out.push(TakeoverAct::H2Read2);
                if w.crashes > 0 {
                    out.push(TakeoverAct::H2Crash);
                }
            }
            H2Step::Read2(_) => {
                out.push(TakeoverAct::H2Take);
                if w.crashes > 0 {
                    out.push(TakeoverAct::H2Crash);
                }
            }
            H2Step::Wrote(_) => {
                out.push(TakeoverAct::H2Verify);
                if w.crashes > 0 {
                    out.push(TakeoverAct::H2Crash);
                }
            }
            H2Step::Held(_) | H2Step::Stopped => {}
        }
    }

    fn next_state(&self, w: &TakeoverWorld, act: TakeoverAct) -> Option<TakeoverWorld> {
        let mut w = w.clone();
        match act {
            TakeoverAct::H1Write => {
                let entry = if self.h1_writes_commit {
                    BucketEntry { server: Some("h1".into()), page: Some("a page") }
                } else {
                    BucketEntry { server: None, page: None }
                };
                if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(2) {
                    v.insert(entry);
                    w.h1 = H1Step::Done(true);
                } else {
                    w.h1 = H1Step::Done(false);
                }
            }
            TakeoverAct::H1Crash => {
                w.crashes -= 1;
                w.h1 = H1Step::Crashed;
            }
            TakeoverAct::H2Read2 => {
                let e2 = w.log.get(&2).cloned();
                w.h2 = H2Step::Read2(e2);
            }
            TakeoverAct::H2Take => {
                let H2Step::Read2(e2) = w.h2.clone() else {
                    return None;
                };
                let entries: Vec<EntryMeta> = e2.into_iter().map(|e| EntryMeta { server: e.server }).collect();
                let number = 2 + entries.len() as u64;
                match lease::taken(&entries, Some("h1"), self.why, "h2", self.takes, self.failed) {
                    Taken::Take => {
                        w.log.entry(number).or_insert(BucketEntry { server: Some("h2".into()), page: None });
                        w.h2 = H2Step::Wrote(number);
                    }
                    _ => w.h2 = H2Step::Stopped,
                }
            }
            TakeoverAct::H2Verify => {
                let H2Step::Wrote(n) = w.h2 else {
                    return None;
                };
                let meta = w.log.get(&n).map(|e| EntryMeta { server: e.server.clone() });
                if lease::found(meta.as_ref(), "h2", true) == Found::Hold {
                    w.h2 = H2Step::Held(n);
                } else {
                    w.h2 = H2Step::Stopped;
                }
            }
            TakeoverAct::H2Crash => {
                w.crashes -= 1;
                w.h2 = H2Step::Stopped;
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("takeover safety", |m: &TakeoverModel, w: &TakeoverWorld| {
            let h1_ok = w.h1 == H1Step::Done(true);
            let h2_held = match w.h2 {
                H2Step::Held(n) => Some(n),
                _ => None,
            };
            if m.h1_writes_commit && h1_ok && h2_held.is_some() {
                return false;
            }
            if h1_ok {
                let expected = if m.h1_writes_commit { Some("h1") } else { None };
                if w.log.get(&2).and_then(|e| e.server.as_deref()) != expected {
                    return false;
                }
            }
            if let Some(n) = h2_held {
                if w.log.get(&n).and_then(|e| e.server.as_deref()) != Some("h2") {
                    return false;
                }
                if matches!(m.takes, Takes::Stopping | Takes::NotActive) {
                    return false;
                }
                if m.why == TakeWhy::Relayed && n == 2 {
                    return false;
                }
            }
            true
        })]
    }
}

#[test]
fn scenario_1_holder_vs_taker_all_givens() {
    let mut total = 0;
    for &commit in &[true, false] {
        for &why in &ALL_WHYS {
            for &takes in &ALL_TAKES {
                for &failed in &[false, true] {
                    let checked = TakeoverModel { h1_writes_commit: commit, why, takes, failed }
                        .checker()
                        .spawn_bfs()
                        .join();
                    total += checked.unique_state_count();
                    checked.assert_properties();
                }
            }
        }
    }
    println!("lease scenario 1 (96 configs): {total} states");
}

// ---------------------------------------------------------------------------
// Scenario 2: Session token / read-your-writes (and tokenless mutant killed)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ReadWorld {
    log: BTreeMap<u64, BucketEntry>,
    h1_copy: u64,
    h1_done: bool,
    h2_step: u8, // 0 idle, 1 claimed 3, 2 wrote 4 & set seen, 3 stopped
    seen: Option<u64>,
    caller_result: Option<(u64, Option<u64>)>, // (answered_at, seen_before)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ReadAct {
    H1Write3,
    H2Claim3,
    H2Write4,
    CallerAskH1,
}

struct ReadModel {
    marked: bool,
}

impl Model for ReadModel {
    type State = ReadWorld;
    type Action = ReadAct;

    fn init_states(&self) -> Vec<ReadWorld> {
        let mut log = BTreeMap::new();
        log.insert(1, BucketEntry { server: Some("h1".into()), page: None });
        log.insert(2, BucketEntry { server: Some("h1".into()), page: Some("h1") });
        vec![ReadWorld { log, h1_copy: 2, h1_done: false, h2_step: 0, seen: None, caller_result: None }]
    }

    fn actions(&self, w: &ReadWorld, out: &mut Vec<ReadAct>) {
        if !w.h1_done {
            out.push(ReadAct::H1Write3);
        }
        match w.h2_step {
            0 => out.push(ReadAct::H2Claim3),
            1 => out.push(ReadAct::H2Write4),
            _ => {}
        }
        if w.caller_result.is_none() {
            out.push(ReadAct::CallerAskH1);
        }
    }

    fn next_state(&self, w: &ReadWorld, act: ReadAct) -> Option<ReadWorld> {
        let mut w = w.clone();
        match act {
            ReadAct::H1Write3 => {
                w.h1_done = true;
                if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(3) {
                    v.insert(BucketEntry { server: Some("h1".into()), page: Some("h1-w") });
                    w.h1_copy = 3;
                }
            }
            ReadAct::H2Claim3 => {
                let entries: Vec<EntryMeta> = w.log.get(&3).map(|e| EntryMeta { server: e.server.clone() }).into_iter().collect();
                if lease::taken(&entries, Some("h1"), TakeWhy::Unanswered, "h2", Takes::Yes, false) == Taken::Take {
                    if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(3) {
                        v.insert(BucketEntry { server: Some("h2".into()), page: None });
                        w.h2_step = 1;
                    } else {
                        w.h2_step = 3;
                    }
                } else {
                    w.h2_step = 3;
                }
            }
            ReadAct::H2Write4 => {
                if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(4) {
                    v.insert(BucketEntry { server: Some("h2".into()), page: Some("h2-w") });
                    w.seen = Some(4);
                    w.h2_step = 2;
                } else {
                    w.h2_step = 3;
                }
            }
            ReadAct::CallerAskH1 => {
                let consistency = if self.marked {
                    w.seen.map(ReadConsistency::AtLeast).unwrap_or(ReadConsistency::Any)
                } else {
                    ReadConsistency::Any
                };
                let ok = match lease::answers(w.h1_copy, consistency) {
                    ReadPlan::Now => true,
                    ReadPlan::Look => {
                        let next = match w.log.get(&(w.h1_copy + 1)) {
                            None => NextEntry::Free,
                            Some(e) => NextEntry::Entry(EntryMeta { server: e.server.clone() }),
                        };
                        lease::caught_up(&next) == CaughtUp::Current
                    }
                };
                w.caller_result = Some((if ok { w.h1_copy } else { 0 }, w.seen));
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("caller never misses own write", |_, w: &ReadWorld| {
            if let Some((answered, Some(seen))) = w.caller_result
                && answered > 0
                && answered < seen
            {
                return false;
            }
            true
        })]
    }
}

#[test]
fn scenario_2_session_token_reads_and_mutant() {
    let ok = ReadModel { marked: true }.checker().spawn_bfs().join();
    println!("lease scenario 2 (marked): {} states", ok.unique_state_count());
    ok.assert_properties();

    let mutant = ReadModel { marked: false }.checker().spawn_bfs().join();
    assert!(
        mutant.discovery("caller never misses own write").is_some(),
        "tokenless mutant must be killed"
    );
}

// ---------------------------------------------------------------------------
// Scenario 3: Two servers open a handed-on database at once -> never both hold
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum OpenStep {
    Idle,
    Read(Option<EntryMeta>),
    Held,
    Followed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct OpenWorld {
    log: BTreeMap<u64, Option<String>>,
    servers: [OpenStep; 2],
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum OpenAct {
    Read(usize),
    Claim(usize),
}

struct OpenModel;

impl Model for OpenModel {
    type State = OpenWorld;
    type Action = OpenAct;

    fn init_states(&self) -> Vec<OpenWorld> {
        let mut log = BTreeMap::new();
        log.insert(1, None); // handed on
        vec![OpenWorld { log, servers: [OpenStep::Idle, OpenStep::Idle] }]
    }

    fn actions(&self, w: &OpenWorld, out: &mut Vec<OpenAct>) {
        for (i, s) in w.servers.iter().enumerate() {
            match s {
                OpenStep::Idle => out.push(OpenAct::Read(i)),
                OpenStep::Read(_) => out.push(OpenAct::Claim(i)),
                OpenStep::Held | OpenStep::Followed => {}
            }
        }
    }

    fn next_state(&self, w: &OpenWorld, act: OpenAct) -> Option<OpenWorld> {
        let mut w = w.clone();
        let name = |i: usize| if i == 0 { "h1".to_string() } else { "h2".to_string() };
        match act {
            OpenAct::Read(i) => {
                let last = w.log.values().next_back().cloned().map(|s| EntryMeta { server: s });
                w.servers[i] = OpenStep::Read(last);
            }
            OpenAct::Claim(i) => {
                let OpenStep::Read(last) = w.servers[i].clone() else {
                    return None;
                };
                match lease::found(last.as_ref(), &name(i), true) {
                    Found::Take => {
                        if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(2) {
                            v.insert(Some(name(i)));
                            w.servers[i] = OpenStep::Held;
                        } else {
                            let e2 = w.log.get(&2).cloned().map(|s| EntryMeta { server: s });
                            w.servers[i] = if lease::found(e2.as_ref(), &name(i), true) == Found::Hold {
                                OpenStep::Held
                            } else {
                                OpenStep::Followed
                            };
                        }
                    }
                    Found::Hold => w.servers[i] = OpenStep::Held,
                    Found::Follow(_) => w.servers[i] = OpenStep::Followed,
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("never both hold", |_, w: &OpenWorld| {
            let holders = w.servers.iter().filter(|s| **s == OpenStep::Held).count();
            holders <= 1
        })]
    }
}

#[test]
fn scenario_3_two_servers_open_handed_on() {
    let checked = OpenModel.checker().spawn_bfs().join();
    println!("lease scenario 3: {} states", checked.unique_state_count());
    checked.assert_properties();
}

// ---------------------------------------------------------------------------
// Scenario 4: Server starting alone (up vs beside & before_running mutants)
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StartOrder {
    Up,
    Beside,
    BeforeRunning,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct StartWorld {
    running: bool,
    log2: Option<String>,
    jobs_done: bool,
    started_done: bool,
    refused: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum StartAct {
    GoRunning,
    RunJobs,
    RunStarted,
}

struct StartModel {
    order: StartOrder,
}

impl StartModel {
    fn do_call(w: &mut StartWorld) {
        let takes = if w.running { Takes::Yes } else { Takes::NotUp };
        let entries: Vec<EntryMeta> = w.log2.clone().into_iter().map(|s| EntryMeta { server: Some(s) }).collect();
        let took = match lease::taken(&entries, None, TakeWhy::Alone, "h2", takes, false) {
            Taken::Refused(lease::RefuseReason::NotUp) => {
                if w.running {
                    lease::taken(&entries, None, TakeWhy::Unrun, "h2", takes, false)
                } else {
                    w.refused = true;
                    return;
                }
            }
            other => other,
        };
        if took == Taken::Take && w.log2.is_none() {
            w.log2 = Some("h2".into());
        }
    }
}

impl Model for StartModel {
    type State = StartWorld;
    type Action = StartAct;

    fn init_states(&self) -> Vec<StartWorld> {
        vec![StartWorld { running: false, log2: None, jobs_done: false, started_done: false, refused: false }]
    }

    fn actions(&self, w: &StartWorld, out: &mut Vec<StartAct>) {
        match self.order {
            StartOrder::Up => {
                if !w.running {
                    out.push(StartAct::GoRunning);
                } else if !w.jobs_done {
                    out.push(StartAct::RunJobs);
                } else if !w.started_done {
                    out.push(StartAct::RunStarted);
                }
            }
            StartOrder::Beside => {
                if !w.running {
                    out.push(StartAct::GoRunning);
                }
                if !w.jobs_done {
                    out.push(StartAct::RunJobs);
                }
                if !w.started_done {
                    out.push(StartAct::RunStarted);
                }
            }
            StartOrder::BeforeRunning => {
                if !w.jobs_done {
                    out.push(StartAct::RunJobs);
                } else if !w.started_done {
                    out.push(StartAct::RunStarted);
                } else if !w.running {
                    out.push(StartAct::GoRunning);
                }
            }
        }
    }

    fn next_state(&self, w: &StartWorld, act: StartAct) -> Option<StartWorld> {
        let mut w = w.clone();
        match act {
            StartAct::GoRunning => w.running = true,
            StartAct::RunJobs => {
                Self::do_call(&mut w);
                w.jobs_done = true;
            }
            StartAct::RunStarted => {
                Self::do_call(&mut w);
                w.started_done = true;
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("no call refused and lease held at end", |_, w: &StartWorld| {
            if w.refused {
                return false;
            }
            if w.running && w.jobs_done && w.started_done {
                return w.log2.as_deref() == Some("h2");
            }
            true
        })]
    }
}

#[test]
fn scenario_4_starting_alone_and_mutants() {
    let up = StartModel { order: StartOrder::Up }.checker().spawn_bfs().join();
    up.assert_properties();

    let beside = StartModel { order: StartOrder::Beside }.checker().spawn_bfs().join();
    assert!(beside.discovery("no call refused and lease held at end").is_some(), "beside mutant must be killed");

    let before = StartModel { order: StartOrder::BeforeRunning }.checker().spawn_bfs().join();
    assert!(before.discovery("no call refused and lease held at end").is_some(), "before_running mutant must be killed");
}

// ---------------------------------------------------------------------------
// Scenario 5: Reopening from kept local copy while another writes (+ blind mutant)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct KeptWorld {
    log: BTreeMap<u64, BucketEntry>,
    h2_step: u8, // 0 idle, 1 claimed 4, 2 wrote 5, 3 handed on 6
    h1_step: u8, // 0 idle, 1 read since 2, 2 held
    h1_read_entries: Vec<BucketEntry>,
    h1_held: Option<(u64, &'static str)>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum KeptAct {
    H2Claim4,
    H2Write5,
    H2HandOn6,
    H1Read,
    H1Take,
}

struct KeptModel {
    blind: bool,
}

impl Model for KeptModel {
    type State = KeptWorld;
    type Action = KeptAct;

    fn init_states(&self) -> Vec<KeptWorld> {
        let mut log = BTreeMap::new();
        log.insert(1, BucketEntry { server: Some("h1".into()), page: None });
        log.insert(2, BucketEntry { server: Some("h1".into()), page: Some("h1's") });
        log.insert(3, BucketEntry { server: None, page: None });
        vec![KeptWorld { log, h2_step: 0, h1_step: 0, h1_read_entries: vec![], h1_held: None }]
    }

    fn actions(&self, w: &KeptWorld, out: &mut Vec<KeptAct>) {
        match w.h2_step {
            0 => out.push(KeptAct::H2Claim4),
            1 => out.push(KeptAct::H2Write5),
            2 => out.push(KeptAct::H2HandOn6),
            _ => {}
        }
        match w.h1_step {
            0 => out.push(KeptAct::H1Read),
            1 => out.push(KeptAct::H1Take),
            _ => {}
        }
    }

    fn next_state(&self, w: &KeptWorld, act: KeptAct) -> Option<KeptWorld> {
        let mut w = w.clone();
        match act {
            KeptAct::H2Claim4 => {
                if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(4) {
                    v.insert(BucketEntry { server: Some("h2".into()), page: None });
                    w.h2_step = 1;
                } else {
                    w.h2_step = 3;
                }
            }
            KeptAct::H2Write5 => {
                if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(5) {
                    v.insert(BucketEntry { server: Some("h2".into()), page: Some("h2's") });
                    w.h2_step = 2;
                } else {
                    w.h2_step = 3;
                }
            }
            KeptAct::H2HandOn6 => {
                w.log.entry(6).or_insert(BucketEntry { server: None, page: None });
                w.h2_step = 3;
            }
            KeptAct::H1Read => {
                let from = lease::from(Some(2), 0);
                let mut entries = Vec::new();
                let mut n = from + 1;
                while let Some(e) = w.log.get(&n) {
                    entries.push(e.clone());
                    n += 1;
                }
                w.h1_read_entries = entries;
                w.h1_step = 1;
            }
            KeptAct::H1Take => {
                let from = lease::from(Some(2), 0);
                let number = from + w.h1_read_entries.len() as u64;
                let last = w.h1_read_entries.last().map(|e| EntryMeta { server: e.server.clone() });
                if lease::found(last.as_ref(), "h1", true) == Found::Take {
                    if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(number + 1) {
                        v.insert(BucketEntry { server: Some("h1".into()), page: None });
                        let mut copy = "h1's";
                        if !self.blind {
                            for e in &w.h1_read_entries {
                                if let Some(p) = e.page {
                                    copy = p;
                                }
                            }
                        }
                        w.h1_held = Some((number + 1, copy));
                    }
                }
                w.h1_step = 2;
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("kept copy matches log", |_, w: &KeptWorld| {
            let Some((num, copy)) = w.h1_held else {
                return true;
            };
            let latest_page = (1..=num).filter_map(|n| w.log.get(&n).and_then(|e| e.page)).last();
            latest_page == Some(copy)
        })]
    }
}

#[test]
fn scenario_5_kept_copy_reopen_and_blind_mutant() {
    let ok = KeptModel { blind: false }.checker().spawn_bfs().join();
    println!("lease scenario 5: {} states", ok.unique_state_count());
    ok.assert_properties();

    let blind = KeptModel { blind: true }.checker().spawn_bfs().join();
    assert!(blind.discovery("kept copy matches log").is_some(), "blind kept-copy mutant must be killed");
}

// ---------------------------------------------------------------------------
// Scenario 6: Holder stops as next build takes over (`returning`), + mutants
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RollRule {
    Now,
    Before,
    NoDrain,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum H1Lifecycle {
    Running,
    Stopping,
    Stopped,
    NextBuild,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct RollWorld {
    log: BTreeMap<u64, Option<String>>,
    h1: H1Lifecycle,
    handed: bool,
    job_result: Option<&'static str>, // "answered", "passed", "refused", "cut"
    h2_step: u8,                      // 0 idle, 1 done
    h2_took: Option<&'static str>,    // "at_once", "free", "unanswered"
    next_holds: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum RollAct {
    H1SayStopping,
    H1RunJob,
    H1EndProcess,
    H1NextBuild,
    H2Call,
}

struct RollModel {
    rule: RollRule,
    peered: bool,
}

impl RollModel {
    fn is_returning(&self, h1: H1Lifecycle) -> bool {
        match self.rule {
            RollRule::Before => h1 == H1Lifecycle::Stopped,
            RollRule::Now | RollRule::NoDrain => {
                let reason = match h1 {
                    H1Lifecycle::Running => None,
                    H1Lifecycle::Stopping => Some("draining"),
                    H1Lifecycle::Stopped | H1Lifecycle::NextBuild => Some("stopped"),
                };
                placement::is_returning(reason, Some("verifying"))
            }
        }
    }

    fn placed(&self, h1: H1Lifecycle) -> Vec<String> {
        let servers = vec!["h1".into(), "h2".into()];
        let mut ready = Vec::new();
        if h1 == H1Lifecycle::Running {
            ready.push("h1".into());
        }
        if self.peered {
            ready.push("h2".into());
        }
        let returning = if self.is_returning(h1) { vec!["h1".into()] } else { vec![] };
        let pool = placement::kept(&ready, &returning, Some("h1"));
        placement::place(&servers, &pool, Some("h1"))
    }
}

impl Model for RollModel {
    type State = RollWorld;
    type Action = RollAct;

    fn init_states(&self) -> Vec<RollWorld> {
        let mut log = BTreeMap::new();
        log.insert(1, Some("h1".into()));
        vec![RollWorld {
            log,
            h1: H1Lifecycle::Running,
            handed: false,
            job_result: None,
            h2_step: 0,
            h2_took: None,
            next_holds: false,
        }]
    }

    fn actions(&self, w: &RollWorld, out: &mut Vec<RollAct>) {
        match w.h1 {
            H1Lifecycle::Running => out.push(RollAct::H1SayStopping),
            H1Lifecycle::Stopping => {
                if self.rule != RollRule::NoDrain {
                    if w.job_result.is_none() {
                        out.push(RollAct::H1RunJob);
                    } else {
                        out.push(RollAct::H1EndProcess);
                    }
                } else {
                    if w.job_result.is_none() {
                        out.push(RollAct::H1RunJob);
                    }
                    out.push(RollAct::H1EndProcess);
                }
            }
            H1Lifecycle::Stopped => {
                if self.rule == RollRule::NoDrain && w.job_result.is_none() {
                    out.push(RollAct::H1RunJob);
                }
                out.push(RollAct::H1NextBuild);
            }
            H1Lifecycle::NextBuild => {
                if self.rule == RollRule::NoDrain && w.job_result.is_none() {
                    out.push(RollAct::H1RunJob);
                }
            }
        }
        if self.peered && w.h2_step == 0 {
            out.push(RollAct::H2Call);
        }
    }

    fn next_state(&self, w: &RollWorld, act: RollAct) -> Option<RollWorld> {
        let mut w = w.clone();
        let next_num = *w.log.keys().next_back().unwrap_or(&0) + 1;
        let last_server = w.log.values().next_back().cloned().flatten();
        let h1_holds = !w.handed && last_server.as_deref() == Some("h1");
        match act {
            RollAct::H1SayStopping => {
                w.h1 = H1Lifecycle::Stopping;
                let pl = self.placed(w.h1);
                if self.rule == RollRule::Before || (!pl.is_empty() && !pl.iter().any(|s| s == "h1")) {
                    w.log.insert(next_num, None);
                    w.handed = true;
                }
            }
            RollAct::H1RunJob => {
                w.job_result = Some(if matches!(w.h1, H1Lifecycle::Stopped | H1Lifecycle::NextBuild) {
                    "cut"
                } else if h1_holds {
                    "answered"
                } else if last_server.as_deref() == Some("h2") || self.peered {
                    "passed"
                } else {
                    "refused"
                });
            }
            RollAct::H1EndProcess => {
                if h1_holds && (self.rule == RollRule::Before || !self.is_returning(w.h1)) {
                    w.log.insert(next_num, None);
                    w.handed = true;
                }
                w.h1 = H1Lifecycle::Stopped;
            }
            RollAct::H1NextBuild => {
                w.h1 = H1Lifecycle::NextBuild;
                let last_meta = w.log.values().next_back().cloned().map(|s| EntryMeta { server: s });
                w.next_holds = lease::found(last_meta.as_ref(), "h1", false) == Found::Hold;
            }
            RollAct::H2Call => {
                w.h2_step = 1;
                let last_meta = w.log.values().next_back().cloned().map(|s| EntryMeta { server: s });
                match lease::found(last_meta.as_ref(), "h2", true) {
                    Found::Follow(Some(ref s)) if s == "h1" => {
                        let pl = self.placed(w.h1);
                        if !pl.iter().any(|x| x == "h1") {
                            w.log.insert(next_num, Some("h2".into()));
                            w.h2_took = Some("at_once");
                        } else if (w.h1 == H1Lifecycle::Running && h1_holds) || w.next_holds {
                            // asked h1 or its next build, answered
                        } else {
                            w.log.insert(next_num, Some("h2".into()));
                            w.h2_took = Some("unanswered");
                        }
                    }
                    Found::Take => {
                        w.log.insert(next_num, Some("h2".into()));
                        w.h2_took = Some("free");
                    }
                    _ => {}
                }
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("rolling takeover preserves calls and lease", |_, w: &RollWorld| {
            if matches!(w.h2_took, Some("at_once" | "free")) {
                return false;
            }
            if matches!(w.job_result, Some("refused" | "cut")) {
                return false;
            }
            if w.h1 == H1Lifecycle::NextBuild && w.h2_took.is_none() && !w.next_holds {
                return false;
            }
            true
        })]
    }
}

#[test]
fn scenario_6_rolling_takeover_and_mutants() {
    for &peered in &[false, true] {
        let ok = RollModel { rule: RollRule::Now, peered }.checker().spawn_bfs().join();
        println!("lease scenario 6 (peered={peered}): {} states", ok.unique_state_count());
        ok.assert_properties();
    }
    for (rule, peered) in [(RollRule::Before, true), (RollRule::Before, false), (RollRule::NoDrain, false)] {
        let m = RollModel { rule, peered }.checker().spawn_bfs().join();
        assert!(
            m.discovery("rolling takeover preserves calls and lease").is_some(),
            "mutant ({rule:?}, peered={peered}) must be killed"
        );
    }
}

// ---------------------------------------------------------------------------
// Scenario 7: Compaction & floor (writer + restore, and slow reader; floorless mutant killed)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CompactWorld {
    log: BTreeMap<u64, BucketEntry>,
    snapshots: BTreeMap<u64, &'static str>,
    floor: u64,
    // Writer part
    keeper_step: u8, // 0 idle, 1 wrote snap 6, 2 removed snap 2, 3 raised floor to 4, 4 removed logs <4
    h1_result: Option<bool>, // Some(true) if h1 was told entry 3 is logged
    restore_done: bool,
    // Reader part
    h3_step: u8, // 0 idle, 1 read snap, 2 read since, 3 held
    h3_from: u64,
    h3_entries: Vec<BucketEntry>,
    h3_held: Option<(u64, &'static str)>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum CompactAct {
    KeepSnap6,
    RemoveSnap2,
    RaiseFloor4,
    PruneLogs,
    H1StaleWrite3,
    RestoreOldBackup,
    H3PickFrom,
    H3ReadSince,
    H3TakeAndOpen,
}

struct CompactModel {
    blind: bool,
    reader_part: bool,
}

impl Model for CompactModel {
    type State = CompactWorld;
    type Action = CompactAct;

    fn init_states(&self) -> Vec<CompactWorld> {
        let mut log = BTreeMap::new();
        log.insert(1, BucketEntry { server: Some("h1".into()), page: None });
        log.insert(2, BucketEntry { server: Some("h1".into()), page: Some("a") });
        log.insert(3, BucketEntry { server: Some("h2".into()), page: None });
        log.insert(4, BucketEntry { server: Some("h2".into()), page: Some("b") });
        log.insert(5, BucketEntry { server: Some("h2".into()), page: Some("c") });
        log.insert(6, BucketEntry { server: Some("h2".into()), page: Some("d") });
        log.insert(7, BucketEntry { server: None, page: None });
        let mut snapshots = BTreeMap::new();
        snapshots.insert(2, "a");
        snapshots.insert(4, "b");
        vec![CompactWorld {
            log,
            snapshots,
            floor: 0,
            keeper_step: 0,
            h1_result: None,
            restore_done: false,
            h3_step: 0,
            h3_from: 0,
            h3_entries: vec![],
            h3_held: None,
        }]
    }

    fn actions(&self, w: &CompactWorld, out: &mut Vec<CompactAct>) {
        match w.keeper_step {
            0 => out.push(CompactAct::KeepSnap6),
            1 => out.push(CompactAct::RemoveSnap2),
            2 => out.push(CompactAct::RaiseFloor4),
            3 => out.push(CompactAct::PruneLogs),
            _ => {}
        }
        if !self.reader_part {
            if w.h1_result.is_none() {
                out.push(CompactAct::H1StaleWrite3);
            }
            if !w.restore_done {
                out.push(CompactAct::RestoreOldBackup);
            }
        } else {
            match w.h3_step {
                0 => out.push(CompactAct::H3PickFrom),
                1 => out.push(CompactAct::H3ReadSince),
                2 => out.push(CompactAct::H3TakeAndOpen),
                _ => {}
            }
        }
    }

    fn next_state(&self, w: &CompactWorld, act: CompactAct) -> Option<CompactWorld> {
        let mut w = w.clone();
        match act {
            CompactAct::KeepSnap6 => {
                w.snapshots.insert(6, "d");
                w.keeper_step = 1;
            }
            CompactAct::RemoveSnap2 => {
                w.snapshots.remove(&2);
                w.keeper_step = 2;
            }
            CompactAct::RaiseFloor4 => {
                w.floor = w.floor.max(4);
                w.keeper_step = 3;
            }
            CompactAct::PruneLogs => {
                let fl = w.floor;
                w.log.retain(|&k, _| k >= fl);
                w.keeper_step = 4;
            }
            CompactAct::H1StaleWrite3 => {
                let written = if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(3) {
                    v.insert(BucketEntry { server: Some("h1".into()), page: Some("h1's") });
                    true
                } else {
                    false
                };
                let ok = written && (self.blind || !lease::gone(3, w.floor));
                w.h1_result = Some(ok);
            }
            CompactAct::RestoreOldBackup => {
                w.restore_done = true;
                w.snapshots.entry(2).or_insert("a");
                w.log.entry(1).or_insert(BucketEntry { server: Some("h1".into()), page: None });
                w.log.entry(2).or_insert(BucketEntry { server: Some("h1".into()), page: Some("a") });
                w.log.entry(3).or_insert(BucketEntry { server: Some("h2".into()), page: None });
            }
            CompactAct::H3PickFrom => {
                let newest_snap = *w.snapshots.keys().next_back().unwrap_or(&0);
                // Suppose h3 had kept copy at 2, or starts at snapshot 2 if it saw snap 2 earlier.
                w.h3_from = if newest_snap <= 2 { lease::from(Some(2), newest_snap) } else { 2 };
                w.h3_step = 1;
            }
            CompactAct::H3ReadSince => {
                let mut entries = Vec::new();
                let mut n = w.h3_from + 1;
                while let Some(e) = w.log.get(&n) {
                    entries.push(e.clone());
                    n += 1;
                }
                if !self.blind && lease::gone(w.h3_from + entries.len() as u64 + 1, w.floor) {
                    // Restart from newest snapshot.
                    w.h3_step = 0;
                    w.h3_from = *w.snapshots.keys().next_back().unwrap_or(&0);
                    w.h3_entries.clear();
                } else {
                    w.h3_entries = entries;
                    w.h3_step = 2;
                }
            }
            CompactAct::H3TakeAndOpen => {
                let num = w.h3_from + w.h3_entries.len() as u64;
                let last = w.h3_entries.last().map(|e| EntryMeta { server: e.server.clone() });
                if lease::found(last.as_ref(), "h3", true) == Found::Take {
                    let written = if let std::collections::btree_map::Entry::Vacant(v) = w.log.entry(num + 1) {
                        v.insert(BucketEntry { server: Some("h3".into()), page: None });
                        true
                    } else {
                        false
                    };
                    if written && (self.blind || !lease::gone(num + 1, w.floor)) {
                        let mut data = if w.h3_from == 2 {
                            "a"
                        } else {
                            *w.snapshots.get(&w.h3_from).unwrap_or(&"a")
                        };
                        for e in &w.h3_entries {
                            if let Some(p) = e.page {
                                data = p;
                            }
                        }
                        w.h3_held = Some((num + 1, data));
                    }
                }
                w.h3_step = 3;
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("compaction safety", |_, w: &CompactWorld| {
            // Stale h1 write at entry 3 must never be answered ok!
            if w.h1_result == Some(true) {
                return false;
            }
            // Database opened from newest snapshot + log after it must always be "d".
            let (&snap_num, &snap_data) = w.snapshots.iter().next_back().unwrap();
            let mut db = snap_data;
            let mut n = snap_num + 1;
            let mut last_num = snap_num;
            while let Some(e) = w.log.get(&n) {
                if let Some(p) = e.page {
                    db = p;
                }
                last_num = n;
                n += 1;
            }
            if db != "d" {
                return false;
            }
            if let Some((h3_num, h3_data)) = w.h3_held
                && (h3_data != "d" || h3_num != last_num)
            {
                return false;
            }
            true
        })]
    }
}

#[test]
fn scenario_7_compaction_and_floor_mutants() {
    for &reader_part in &[false, true] {
        let ok = CompactModel { blind: false, reader_part }.checker().spawn_bfs().join();
        println!("lease scenario 7 (reader={reader_part}): {} states", ok.unique_state_count());
        ok.assert_properties();

        let blind = CompactModel { blind: true, reader_part }.checker().spawn_bfs().join();
        assert!(
            blind.discovery("compaction safety").is_some(),
            "floorless mutant (reader={reader_part}) must be killed"
        );
    }
}

#[path = "../../../tooling/explore/pure.rs"]
mod pure;

#[test]
fn pure_database_modules_do_no_io() {
    let found = pure::impure(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/database"));
    assert!(found.is_empty(), "a pure module reaches the world:\n{}", found.join("\n"));
}
