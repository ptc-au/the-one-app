// @pure
//! Pure alarm and scheduled-job state transitions (`Database.Timers`).
//!
//! Guarantees (model-checked in `checks/database_timers.rs`):
//! 1. While the database has any timer, there is always a bucket alarm marker at `<= min(at)`,
//!    even with concurrent `setAlarm` / `reconcile`, crashes, and lost bucket calls (no clock relied on).
//! 2. Each scheduled job or timer is marked as fired inside the database transaction *before* its
//!    handler is invoked, so even across lease handovers or restarts, it fires at most once per due time.
use std::collections::BTreeMap;

/// A one-shot or repeating timer stored in SQLite (`database_timers`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Timer {
    pub job: String,
    pub tool: String,
    pub inputs: String,
    /// Due time in Unix seconds (or milliseconds for Durable Object `setAlarm`).
    pub at: i64,
    /// Optional repeat interval in the same unit as `at`.
    pub every: Option<i64>,
}

/// A periodic scheduled job declared by an app.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ScheduledJob {
    pub job: String,
    pub tool: String,
    pub inputs: String,
    pub every: i64,
}

/// A due job or timer returned by `due_at`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct DueItem {
    pub job: String,
    pub at: i64,
    pub tool: String,
    pub inputs: String,
}

/// Decision made inside a transaction that modified `database_timers`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ArmedDecision {
    /// Existing alarm marker is already `<= first_timer` (or there are no timers): commit as-is.
    Ok,
    /// The alarm written for this retry (`at`, `epoch`) satisfies `first_timer`: update `database_alarm` and commit.
    UpdateArmed { armed: i64, epoch: u64 },
    /// Roll back, write a bucket alarm marker for `at`, and retry the transaction with `(at, epoch)`.
    NeedAlarm { at: i64, epoch: u64 },
}

/// Plan computed inside `reconcile`'s transaction.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ReconcilePlan {
    /// If `Some(at)`, write a new bucket alarm marker for `at` after the transaction commits.
    pub write_alarm: Option<i64>,
    /// Bucket alarm keys strictly before `first_timer` (or all keys if no timers) to remove after commit.
    pub remove_keys: Vec<String>,
    /// If `Some((armed, epoch))`, update `database_alarm` inside the transaction before committing.
    pub update_armed: Option<(Option<i64>, u64)>,
}

/// Decides whether a transaction that modified timers may commit (`Database.Timers.armed!/2`).
/// `written` is `Some((at, epoch))` when this transaction is retrying after writing a bucket alarm marker.
pub fn check_armed(
    first_timer: Option<i64>,
    armed: Option<i64>,
    epoch: u64,
    written: Option<(i64, u64)>,
) -> ArmedDecision {
    let Some(first) = first_timer else {
        return ArmedDecision::Ok;
    };
    if let Some(a) = armed
        && a <= first
    {
        return ArmedDecision::Ok;
    }
    if let Some((w_at, w_epoch)) = written
        && w_epoch == epoch
        && w_at <= first
    {
        return ArmedDecision::UpdateArmed { armed: w_at, epoch };
    }
    ArmedDecision::NeedAlarm { at: first, epoch }
}

/// Computes what `reconcile` must update in the DB and in the bucket (`Database.Timers.reconcile/2`).
/// `bucket_alarms` is the list of `(key, due)` listed from the bucket before the transaction.
pub fn reconcile_plan(
    first_timer: Option<i64>,
    bucket_alarms: &[(String, i64)],
    current_epoch: u64,
) -> ReconcilePlan {
    let early: Vec<String> = bucket_alarms
        .iter()
        .filter(|(_, due)| match first_timer {
            None => true,
            Some(first) => *due < first,
        })
        .map(|(k, _)| k.clone())
        .collect();

    let update_armed = if !early.is_empty() {
        Some((first_timer, current_epoch + 1))
    } else {
        None
    };

    let write_alarm = match first_timer {
        Some(first) if !bucket_alarms.iter().any(|(_, due)| *due == first) => Some(first),
        _ => None,
    };

    ReconcilePlan { write_alarm, remove_keys: early, update_armed }
}

/// Finds all scheduled jobs and timers due at `now`, and mutates `timers` and `scheduled_fired`
/// in place (representing the SQLite transaction) so each due item is marked as run *before* it fires.
pub fn due_at(
    timers: &mut BTreeMap<String, Timer>,
    jobs: &[ScheduledJob],
    scheduled_fired: &mut BTreeMap<String, i64>,
    now: i64,
) -> Vec<DueItem> {
    let mut out = Vec::new();

    for j in jobs {
        let at = now.div_euclid(j.every) * j.every;
        match scheduled_fired.get(&j.job).copied() {
            Some(fired) if fired >= at => {}
            prev => {
                scheduled_fired.insert(j.job.clone(), at);
                if prev.is_some() {
                    out.push(DueItem {
                        job: j.job.clone(),
                        at,
                        tool: j.tool.clone(),
                        inputs: j.inputs.clone(),
                    });
                }
            }
        }
    }

    let due_keys: Vec<String> = timers
        .iter()
        .filter(|(_, t)| t.at <= now)
        .map(|(k, _)| k.clone())
        .collect();

    for key in due_keys {
        if let Some(mut t) = timers.remove(&key) {
            let fired_at = t.at;
            out.push(DueItem {
                job: format!("timer {}", t.job),
                at: fired_at,
                tool: t.tool.clone(),
                inputs: t.inputs.clone(),
            });
            if let Some(every) = t.every {
                t.at = fired_at + every * ((now - fired_at) / every + 1);
                timers.insert(key, t);
            }
        }
    }

    out
}

/// Parses the due timestamp from an alarm marker key `<prefix><due>-<id>`.
pub fn parse_alarm_due(prefix: &str, key: &str) -> Option<i64> {
    let rest = key.strip_prefix(prefix)?;
    let due_str = rest.split('-').next()?;
    due_str.parse::<i64>().ok()
}

/// Formats an alarm marker key `<prefix><due>-<id>`.
pub fn format_alarm_key(prefix: &str, due: i64, id: &str) -> String {
    format!("{prefix}{due}-{id}")
}
