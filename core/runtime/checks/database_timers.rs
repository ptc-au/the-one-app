//! An Actor's alarm and its bucket markers, checked in every interleaving: `cargo test -p runtime --test database_timers`.
//!
//! Transactions setting the alarm and `reconcile` removing markers, with server crashes and lost bucket calls,
//! deciding by `timers.rs`'s own rules: while the database has an alarm, a marker no later than it is in the bucket.
//! That the alarm runs once is the log's: it's cleared in a logged transaction (`checks/database_lease.rs`).
use runtime::database::timers::{self, ArmedDecision};
use stateright::{Checker, Model, Property};
use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// Part A: Alarm arming & reconciliation (never stranded)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum SetStep {
    Idle,
    /// Retrying after writing an alarm marker `(at, epoch)`.
    NeedWrite {
        at: i64,
        epoch: u64,
    },
    /// Alarm written, ready to retry transaction.
    Retry {
        written: (i64, u64),
    },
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
                w.reconcilers[i] =
                    ReconcileStep::Committed { write_alarm: plan.write_alarm, remove_keys: plan.remove_keys };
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
// Part B: One-time listing on activation / takeover (no polling)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ActiveServer {
    activation: u64,
    synced: u64,
    /// Whether this server holds the DB locally, and what alarm its local copy remembers.
    held: Option<Option<i64>>,
    stale: bool,
    /// Alarm marker loaded from the bucket on activation, until the DB is opened fresh.
    marked: Option<i64>,
    /// Deployed generation loaded in memory.
    deployed: u8,
}

impl ActiveServer {
    fn new() -> Self {
        Self { activation: 0, synced: 0, held: None, stale: false, marked: None, deployed: 0 }
    }

    fn effective_alarm(&self) -> Option<i64> {
        match (self.marked, self.held.flatten()) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct TakeoverWorld {
    servers: [ActiveServer; 2],
    active: usize,
    /// What's in the bucket: alarm marker (due time) and deployed generation.
    bucket_alarm: Option<i64>,
    bucket_deployed: u8,
    /// Whether the alarm has fired.
    fired: bool,
    takeovers_left: u8,
    deploys_left: u8,
    sets_left: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum TakeoverAct {
    /// Active server does its one-time listing for its current activation.
    Sync,
    /// Active server deploys a new generation (updates bucket + own memory).
    Deploy,
    /// Active server sets an alarm (opens/renews DB if needed, writes marker + own memory).
    SetAlarm(i64),
    /// Active server rings a due alarm from its in-memory `alarms()` (no bucket listing).
    Ring,
    /// Edge switches active server to the other one (takeover / handback).
    Takeover,
    /// Edge advances epoch back to the same server after a brief switch (`was_me` epoch jump).
    EpochJump,
}

struct TakeoverModel;

impl Model for TakeoverModel {
    type State = TakeoverWorld;
    type Action = TakeoverAct;

    fn init_states(&self) -> Vec<TakeoverWorld> {
        let mut s0 = ActiveServer::new();
        s0.activation = 1;
        vec![TakeoverWorld {
            servers: [s0, ActiveServer::new()],
            active: 0,
            bucket_alarm: None,
            bucket_deployed: 0,
            fired: false,
            takeovers_left: 2,
            deploys_left: 2,
            sets_left: 2,
        }]
    }

    fn actions(&self, w: &TakeoverWorld, out: &mut Vec<TakeoverAct>) {
        let me = &w.servers[w.active];
        if me.synced != me.activation {
            out.push(TakeoverAct::Sync);
        } else {
            if w.deploys_left > 0 {
                out.push(TakeoverAct::Deploy);
            }
            if w.sets_left > 0 && w.bucket_alarm.is_none() {
                out.push(TakeoverAct::SetAlarm(10));
            }
            if me.effective_alarm().is_some() {
                out.push(TakeoverAct::Ring);
            }
        }
        if w.takeovers_left > 0 {
            out.push(TakeoverAct::Takeover);
            out.push(TakeoverAct::EpochJump);
        }
    }

    fn next_state(&self, w: &TakeoverWorld, act: TakeoverAct) -> Option<TakeoverWorld> {
        let mut w = w.clone();
        let i = w.active;
        match act {
            TakeoverAct::Sync => {
                let s = &mut w.servers[i];
                s.deployed = w.bucket_deployed;
                // Mirrors `ActorHost::load_marked`: keeps bucket marker unless held fresh (not stale).
                let fresh_held = s.held.is_some() && !s.stale;
                s.marked = if fresh_held { None } else { w.bucket_alarm };
                s.synced = s.activation;
            }
            TakeoverAct::Deploy => {
                w.deploys_left -= 1;
                w.bucket_deployed += 1;
                w.servers[i].deployed = w.bucket_deployed;
            }
            TakeoverAct::SetAlarm(at) => {
                w.sets_left -= 1;
                w.bucket_alarm = Some(at);
                w.fired = false;
                let s = &mut w.servers[i];
                s.stale = false;
                s.marked = None;
                s.held = Some(Some(at));
            }
            TakeoverAct::Ring => {
                let s = &mut w.servers[i];
                s.stale = false;
                s.marked = None;
                if w.bucket_alarm.take().is_some() {
                    w.fired = true;
                }
                s.held = Some(None);
            }
            TakeoverAct::Takeover => {
                w.takeovers_left -= 1;
                let next = 1 - i;
                w.active = next;
                let s = &mut w.servers[next];
                if s.held.is_some() {
                    s.stale = true;
                }
                s.activation += 1;
            }
            TakeoverAct::EpochJump => {
                w.takeovers_left -= 1;
                let s = &mut w.servers[i];
                if s.held.is_some() {
                    s.stale = true;
                }
                s.activation += 1;
            }
        }
        Some(w)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("synced active server has latest deploy", |_, w: &TakeoverWorld| {
                let s = &w.servers[w.active];
                s.synced != s.activation || s.deployed == w.bucket_deployed
            }),
            Property::always("synced active server sees every pending alarm", |_, w: &TakeoverWorld| {
                let s = &w.servers[w.active];
                s.synced != s.activation || w.bucket_alarm.is_none() || s.effective_alarm() == w.bucket_alarm
            }),
        ]
    }
}

#[test]
fn takeover_finds_alarm_and_deploy_without_polling() {
    let checked = TakeoverModel.checker().spawn_bfs().join();
    println!("takeover no-polling: {} states", checked.unique_state_count());
    checked.assert_properties();
}
