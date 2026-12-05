//! Alarms and scheduled timers, checked with Stateright (port of `apps/database/server/checks/timers.exs`).
//!
//! Part A (scenarios 1–4): concurrent `setAlarm`/`setTimer` transactions and `reconcile` with server crashes
//! and lost bucket calls -> while the database has any timer, a bucket alarm marker `<= min(at)` always exists.
//!
//! Part B (scenarios 5–6): two servers running `due_at` across lease handovers -> no job or timer is ever
//! fired twice for the same due time (plus mutant that marks after firing is killed).
use runtime::database::timers::{self, ArmedDecision, ScheduledJob, Timer};
use stateright::{Checker, Model, Property};
use std::collections::{BTreeMap, BTreeSet};

// ---------------------------------------------------------------------------
// Part A: Alarm arming & reconciliation (never stranded)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum SetStep {
    Idle,
    /// Retrying after writing an alarm marker `(at, epoch)`.
    NeedWrite { at: i64, epoch: u64 },
    /// Alarm written, ready to retry transaction.
    Retry { written: (i64, u64) },
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ReconcileStep {
    Idle,
    Listed(Vec<(String, i64)>),
    Committed { write_alarm: Option<i64>, remove_keys: Vec<String> },
    WroteAlarm { remove_keys: Vec<String> },
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct AlarmWorld {
    timers: BTreeMap<String, i64>,
    armed: Option<i64>,
    epoch: u64,
    bucket: BTreeMap<String, i64>, // key -> due
    next_id: u32,
    setters: Vec<(String, i64, SetStep)>,
    reconcilers: Vec<ReconcileStep>,
    crashes_left: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum AlarmAct {
    SetTry(usize),
    SetWriteAlarm(usize),
    SetCrash(usize),
    RecList(usize),
    RecCommit(usize),
    RecWrite(usize),
    RecRemove(usize),
    RecCrash(usize),
}

struct AlarmModel {
    init_timers: Vec<(&'static str, i64)>,
    init_alarms: Vec<i64>,
    init_armed: Option<i64>,
    setters: Vec<(&'static str, i64)>,
    reconciler_count: usize,
}

impl AlarmWorld {
    fn first_timer(&self) -> Option<i64> {
        self.timers.values().copied().min()
    }

    fn all_done(&self) -> bool {
        self.setters.iter().all(|(_, _, s)| *s == SetStep::Done)
            && self.reconcilers.iter().all(|r| *r == ReconcileStep::Done)
    }

    fn stranded(&self) -> bool {
        let Some(first) = self.first_timer() else {
            return false;
        };
        !self.bucket.values().any(|&due| due <= first)
    }
}

impl Model for AlarmModel {
    type State = AlarmWorld;
    type Action = AlarmAct;

    fn init_states(&self) -> Vec<AlarmWorld> {
        let mut timers = BTreeMap::new();
        for &(job, at) in &self.init_timers {
            timers.insert(job.to_string(), at);
        }
        let mut bucket = BTreeMap::new();
        for (i, &at) in self.init_alarms.iter().enumerate() {
            bucket.insert(format!("{at}-init{i}"), at);
        }
        vec![AlarmWorld {
            timers,
            armed: self.init_armed,
            epoch: 0,
            bucket,
            next_id: 1,
            setters: self.setters.iter().map(|&(j, a)| (j.to_string(), a, SetStep::Idle)).collect(),
            reconcilers: vec![ReconcileStep::Idle; self.reconciler_count],
            crashes_left: 1,
        }]
    }

    fn actions(&self, w: &AlarmWorld, out: &mut Vec<AlarmAct>) {
        for (i, (_, _, st)) in w.setters.iter().enumerate() {
            match st {
                SetStep::Idle | SetStep::Retry { .. } => {
                    out.push(AlarmAct::SetTry(i));
                    if w.crashes_left > 0 && matches!(st, SetStep::Retry { .. }) {
                        out.push(AlarmAct::SetCrash(i));
                    }
                }
                SetStep::NeedWrite { .. } => {
                    out.push(AlarmAct::SetWriteAlarm(i));
                    if w.crashes_left > 0 {
                        out.push(AlarmAct::SetCrash(i));
                    }
                }
                SetStep::Done => {}
            }
        }
        for (i, st) in w.reconcilers.iter().enumerate() {
            match st {
                ReconcileStep::Idle => out.push(AlarmAct::RecList(i)),
                ReconcileStep::Listed(_) => {
                    out.push(AlarmAct::RecCommit(i));
                    if w.crashes_left > 0 {
                        out.push(AlarmAct::RecCrash(i));
                    }
                }
                ReconcileStep::Committed { .. } => {
                    out.push(AlarmAct::RecWrite(i));
                    if w.crashes_left > 0 {
                        out.push(AlarmAct::RecCrash(i));
                    }
                }
                ReconcileStep::WroteAlarm { .. } => {
                    out.push(AlarmAct::RecRemove(i));
                    if w.crashes_left > 0 {
                        out.push(AlarmAct::RecCrash(i));
                    }
                }
                ReconcileStep::Done => {}
            }
        }
    }

    fn next_state(&self, w: &AlarmWorld, act: AlarmAct) -> Option<AlarmWorld> {
        let mut w = w.clone();
        match act {
            AlarmAct::SetTry(i) => {
                let (job, at, step) = w.setters[i].clone();
                let written = match step {
                    SetStep::Idle => None,
                    SetStep::Retry { written } => Some(written),
                    _ => return None,
                };
                let mut candidate = w.timers.clone();
                candidate.insert(job.clone(), at);
                let first = candidate.values().copied().min();
                match timers::check_armed(first, w.armed, w.epoch, written) {
                    ArmedDecision::Ok => {
                        w.timers = candidate;
                        w.setters[i].2 = SetStep::Done;
                    }
                    ArmedDecision::UpdateArmed { armed, epoch } => {
                        w.timers = candidate;
                        w.armed = Some(armed);
                        w.epoch = epoch;
                        w.setters[i].2 = SetStep::Done;
                    }
                    ArmedDecision::NeedAlarm { at: need_at, epoch } => {
                        w.setters[i].2 = SetStep::NeedWrite { at: need_at, epoch };
                    }
                }
            }
            AlarmAct::SetWriteAlarm(i) => {
                let SetStep::NeedWrite { at, epoch } = w.setters[i].2 else {
                    return None;
                };
                let id = w.next_id;
                w.next_id += 1;
                w.bucket.insert(format!("{at}-{id}"), at);
                w.setters[i].2 = SetStep::Retry { written: (at, epoch) };
            }
            AlarmAct::SetCrash(i) => {
                w.crashes_left -= 1;
                w.setters[i].2 = SetStep::Done;
            }
            AlarmAct::RecList(i) => {
                let listed: Vec<(String, i64)> = w.bucket.iter().map(|(k, &v)| (k.clone(), v)).collect();
                w.reconcilers[i] = ReconcileStep::Listed(listed);
            }
            AlarmAct::RecCommit(i) => {
                let ReconcileStep::Listed(alarms) = w.reconcilers[i].clone() else {
                    return None;
                };
                let plan = timers::reconcile_plan(w.first_timer(), &alarms, w.epoch);
                if let Some((armed, epoch)) = plan.update_armed {
                    w.armed = armed;
                    w.epoch = epoch;
                }
                w.reconcilers[i] = ReconcileStep::Committed {
                    write_alarm: plan.write_alarm,
                    remove_keys: plan.remove_keys,
                };
            }
            AlarmAct::RecWrite(i) => {
                let ReconcileStep::Committed { write_alarm, remove_keys } = w.reconcilers[i].clone() else {
                    return None;
                };
                if let Some(at) = write_alarm {
                    let id = w.next_id;
                    w.next_id += 1;
                    w.bucket.insert(format!("{at}-{id}"), at);
                }
                w.reconcilers[i] = ReconcileStep::WroteAlarm { remove_keys };
            }
            AlarmAct::RecRemove(i) => {
                let ReconcileStep::WroteAlarm { mut remove_keys } = w.reconcilers[i].clone() else {
                    return None;
                };
                if let Some(k) = remove_keys.pop() {
                    w.bucket.remove(&k);
                }
                if remove_keys.is_empty() {
                    w.reconcilers[i] = ReconcileStep::Done;
                } else {
                    w.reconcilers[i] = ReconcileStep::WroteAlarm { remove_keys };
                }
            }
            AlarmAct::RecCrash(i) => {
                w.crashes_left -= 1;
                w.reconcilers[i] = ReconcileStep::Done;
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("no timer ever stranded", |_, w: &AlarmWorld| !w.all_done() || !w.stranded())]
    }
}

#[test]
fn alarm_reconcile_scenarios_never_strand() {
    let scenarios = [
        // Scenario 1: timer set earlier (40) and another later (150) as reconcile removes alarm at 100
        AlarmModel {
            init_timers: vec![("lease", 100)],
            init_alarms: vec![100],
            init_armed: Some(100),
            setters: vec![("lease", 150), ("tick", 40)],
            reconciler_count: 1,
        },
        // Scenario 2: timer set for the exact time of the alarm being removed
        AlarmModel {
            init_timers: vec![],
            init_alarms: vec![100],
            init_armed: Some(100),
            setters: vec![("retry", 100)],
            reconciler_count: 1,
        },
        // Scenario 3: two reconciles at once, as a timer is set earlier than both
        AlarmModel {
            init_timers: vec![("lease", 100)],
            init_alarms: vec![60, 100],
            init_armed: Some(60),
            setters: vec![("tick", 30)],
            reconciler_count: 2,
        },
        // Scenario 4: database with timers and no armed alarm yet (None)
        AlarmModel {
            init_timers: vec![("lease", 100)],
            init_alarms: vec![100],
            init_armed: None,
            setters: vec![("lease", 200)],
            reconciler_count: 1,
        },
    ];

    for (idx, model) in scenarios.into_iter().enumerate() {
        let checked = model.checker().spawn_bfs().join();
        println!("timers scenario {}: {} states", idx + 1, checked.unique_state_count());
        checked.assert_properties();
    }
}

// ---------------------------------------------------------------------------
// Part B: Two servers' schedule calls (scenarios 5–6, never called twice)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum SchedStep {
    Idle,
    /// Mutant only: read due items without marking them yet.
    ReadUnmarked(Vec<(String, i64)>),
    /// Marked in DB, firing each due item.
    Firing(Vec<(String, i64)>),
    Done,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SchedWorld {
    timers: BTreeMap<String, Timer>,
    scheduled_fired: BTreeMap<String, i64>,
    servers: [(i64, SchedStep); 2],
    /// `(job, at) -> set of server indices that fired it`.
    runs: BTreeMap<(String, i64), BTreeSet<usize>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum SchedAct {
    CheckDue(usize),
    FireOne(usize),
    MarkAfterMutant(usize),
}

struct SchedModel {
    init_timers: Vec<(&'static str, i64)>,
    times: [i64; 2],
    mark_after_mutant: bool,
}

impl SchedModel {
    fn jobs() -> Vec<ScheduledJob> {
        vec![ScheduledJob { job: "expire {}".into(), tool: "expire".into(), inputs: "{}".into(), every: 60 }]
    }
}

impl Model for SchedModel {
    type State = SchedWorld;
    type Action = SchedAct;

    fn init_states(&self) -> Vec<SchedWorld> {
        let mut timers = BTreeMap::new();
        for &(job, at) in &self.init_timers {
            timers.insert(
                job.to_string(),
                Timer { job: job.to_string(), tool: job.to_string(), inputs: "{}".into(), at, every: None },
            );
        }
        let mut scheduled_fired = BTreeMap::new();
        scheduled_fired.insert("expire {}".into(), 0);
        vec![SchedWorld {
            timers,
            scheduled_fired,
            servers: [(self.times[0], SchedStep::Idle), (self.times[1], SchedStep::Idle)],
            runs: BTreeMap::new(),
        }]
    }

    fn actions(&self, w: &SchedWorld, out: &mut Vec<SchedAct>) {
        for (i, (_, step)) in w.servers.iter().enumerate() {
            match step {
                SchedStep::Idle => out.push(SchedAct::CheckDue(i)),
                SchedStep::ReadUnmarked(_) => out.push(SchedAct::MarkAfterMutant(i)),
                SchedStep::Firing(_) => out.push(SchedAct::FireOne(i)),
                SchedStep::Done => {}
            }
        }
    }

    fn next_state(&self, w: &SchedWorld, act: SchedAct) -> Option<SchedWorld> {
        let mut w = w.clone();
        match act {
            SchedAct::CheckDue(i) => {
                let now = w.servers[i].0;
                if self.mark_after_mutant {
                    // Mutant: read what's due without persisting the mark until after firing.
                    let mut t_copy = w.timers.clone();
                    let mut f_copy = w.scheduled_fired.clone();
                    let due = timers::due_at(&mut t_copy, &Self::jobs(), &mut f_copy, now);
                    let items: Vec<(String, i64)> = due.into_iter().map(|d| (d.job, d.at)).collect();
                    w.servers[i].1 = SchedStep::ReadUnmarked(items);
                } else {
                    let due = timers::due_at(&mut w.timers, &Self::jobs(), &mut w.scheduled_fired, now);
                    let items: Vec<(String, i64)> = due.into_iter().map(|d| (d.job, d.at)).collect();
                    w.servers[i].1 = if items.is_empty() { SchedStep::Done } else { SchedStep::Firing(items) };
                }
            }
            SchedAct::MarkAfterMutant(i) => {
                let SchedStep::ReadUnmarked(items) = w.servers[i].1.clone() else {
                    return None;
                };
                for (job, at) in &items {
                    w.runs.entry((job.clone(), *at)).or_default().insert(i);
                }
                let now = w.servers[i].0;
                let _ = timers::due_at(&mut w.timers, &Self::jobs(), &mut w.scheduled_fired, now);
                w.servers[i].1 = SchedStep::Done;
            }
            SchedAct::FireOne(i) => {
                let SchedStep::Firing(mut items) = w.servers[i].1.clone() else {
                    return None;
                };
                if let Some((job, at)) = items.pop() {
                    w.runs.entry((job, at)).or_default().insert(i);
                }
                w.servers[i].1 = if items.is_empty() { SchedStep::Done } else { SchedStep::Firing(items) };
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("no job or timer fired twice", |_, w: &SchedWorld| {
            w.runs.values().all(|servers| servers.len() <= 1)
        })]
    }
}

#[test]
fn schedule_calls_never_fire_twice_and_kill_mutant() {
    // Scenario 5: two schedule calls for the same times (120, 125)
    let s5 = SchedModel {
        init_timers: vec![("lease", 100), ("tick", 90)],
        times: [120, 125],
        mark_after_mutant: false,
    }
    .checker()
    .spawn_bfs()
    .join();
    println!("schedule scenario 5: {} states", s5.unique_state_count());
    s5.assert_properties();

    // Scenario 6: schedule call after the next time (120, 185)
    let s6 = SchedModel { init_timers: vec![], times: [120, 185], mark_after_mutant: false }
        .checker()
        .spawn_bfs()
        .join();
    println!("schedule scenario 6: {} states", s6.unique_state_count());
    s6.assert_properties();

    // Mutant: marking as run after firing must be caught!
    let mutant = SchedModel {
        init_timers: vec![("lease", 100)],
        times: [120, 125],
        mark_after_mutant: true,
    }
    .checker()
    .spawn_bfs()
    .join();
    assert!(mutant.discovery("no job or timer fired twice").is_some(), "mark-after mutant must be killed");
}
