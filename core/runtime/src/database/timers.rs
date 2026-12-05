// @pure
//! An Actor's alarm (`ctx.storage.setAlarm`) and the bucket's alarm markers that wake its database
//! (`Database.Timers`). While the database has an alarm, a marker no later than it is in the bucket, whatever order
//! transactions, the bucket's calls and a server stopping take, and no clock decides that
//! (`checks/database_timers.rs`). An early marker is only a wasted look. The alarm is cleared in the logged
//! transaction that finds it due, before `alarm()` runs, so the log's fencing has one server run it, once.

/// Decision made inside a transaction that modified `database_timers`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ArmedDecision {
    /// Existing alarm marker is already `<= alarm` (or there are no timers): commit as-is.
    Ok,
    /// The alarm written for this retry (`at`, `epoch`) satisfies `alarm`: update `database_alarm` and commit.
    UpdateArmed { armed: i64, epoch: u64 },
    /// Roll back, write a bucket alarm marker for `at`, and retry the transaction with `(at, epoch)`.
    NeedAlarm { at: i64, epoch: u64 },
}

/// Plan computed inside `reconcile`'s transaction.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ReconcilePlan {
    /// If `Some(at)`, write a new bucket alarm marker for `at` after the transaction commits.
    pub write_alarm: Option<i64>,
    /// Bucket alarm keys strictly before `alarm` (or all keys if no timers) to remove after commit.
    pub remove_keys: Vec<String>,
    /// If `Some((armed, epoch))`, update `database_alarm` inside the transaction before committing.
    pub update_armed: Option<(Option<i64>, u64)>,
}

/// Decides whether a transaction that modified timers may commit (`Database.Timers.armed!/2`).
/// `written` is `Some((at, epoch))` when this transaction is retrying after writing a bucket alarm marker.
pub fn check_armed(
    alarm: Option<i64>,
    armed: Option<i64>,
    epoch: u64,
    written: Option<(i64, u64)>,
) -> ArmedDecision {
    let Some(first) = alarm else {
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
    alarm: Option<i64>,
    bucket_alarms: &[(String, i64)],
    current_epoch: u64,
) -> ReconcilePlan {
    let early: Vec<String> = bucket_alarms
        .iter()
        .filter(|(_, due)| match alarm {
            None => true,
            Some(first) => *due < first,
        })
        .map(|(k, _)| k.clone())
        .collect();

    let update_armed = if !early.is_empty() {
        Some((alarm, current_epoch + 1))
    } else {
        None
    };

    let write_alarm = match alarm {
        Some(first) if !bucket_alarms.iter().any(|(_, due)| *due == first) => Some(first),
        _ => None,
    };

    ReconcilePlan { write_alarm, remove_keys: early, update_armed }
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
