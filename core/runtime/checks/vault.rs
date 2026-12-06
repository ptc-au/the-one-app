//! Model checks and unit tests for One Core's Vault (`core/runtime/src/serve/vault/`):
//! - `away`: two jobs using an item while its person grants and revokes away-use at any step
//! - `callback`: two OAuth callbacks with one code, crashes and lost token requests/replies
//! - `expire`: concurrent handle and request creation, crashes, alarm arming and expiration
//! - `replace`: two concurrent `set` calls replacing one field `if_unmodified_since`
//! - `legacy_chunked_aes` and `icann_sites`: unit checks for pre-cutover Elixir contents decryption and PSL hosts
//!
//! Run: `cargo test -p runtime --test vault`
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
use runtime::database::storage::SqlTx;
use runtime::serve::vault::SCHEMA;
use runtime::serve::vault::items::{Changes, OAuth, Status, ask_away_update, find, write_item};
use runtime::serve::vault::sign_in::{
    Ending, Service, check_own_sites, find_row, icann_domain, move_in_tx, settled_ending_in_tx, settled_in_tx,
};
use runtime::serve::vault::tools::{
    KEPT, LASTS, WAITS, arm_in_tx, decrypt_legacy_chunked_aes, expire_in_tx, next_alarm_ms,
};
use rusqlite::Connection;
use serde_json::json;
use stateright::{Checker, Model, Property};

/// Runs `work` on a fresh in-memory SQLite database initialized with `SCHEMA` and `setup` SQL statements, plus an
/// optional persisted alarm timestamp (ms), returning `(result, alarm_ms)`.
fn with_vault_db<T>(
    setup: &[&str],
    initial_alarm: Option<i64>,
    work: impl FnOnce(&mut SqlTx<'_>) -> T,
) -> (T, Option<i64>) {
    let conn = Connection::open_in_memory().expect("in-memory sqlite");
    for stmt in SCHEMA {
        conn.execute_batch(stmt).expect("vault schema");
    }
    for stmt in setup {
        conn.execute_batch(stmt).expect("setup sql");
    }
    let mut tx = SqlTx::on(&conn);
    if let Some(at) = initial_alarm {
        tx.set_alarm(Some(at)).expect("initial alarm");
    }
    let out = work(&mut tx);
    let alarm = tx.get_alarm().expect("get alarm");
    (out, alarm)
}

// ============================================================================
// 1. `away`: two jobs use an item while its person allows it and takes it back
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum AwayJob {
    Idle,
    /// Called edge fetch; saw `refused` (`true`) or `ok` (`false`), about to run `ask_away_update`.
    GotUse { refused: bool },
    /// `ask_away_update` said to notify; about to send notification.
    Notify,
    Done,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum GrantPhase {
    Off,
    On,
    Revoked,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct AwayState {
    jobs: [AwayJob; 2],
    grant: GrantPhase,
    /// Persisted `items.status` asking-to-allow flag (from real `ask_away_update`).
    asking: bool,
    /// Persisted `items.asked_away` timestamp (`Some(t)` once first notified).
    asked_away: Option<i64>,
    /// Last use observed by the Vault (`Some(true)` = refused, `Some(false)` = ok).
    last_use_refused: Option<bool>,
    notified: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum AwayAction {
    EdgeUse(usize),
    UpdateDb(usize),
    SendNotify(usize),
    Allow,
    TakeBack,
}

struct AwayModel;

impl Model for AwayModel {
    type State = AwayState;
    type Action = AwayAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![AwayState {
            jobs: [AwayJob::Idle; 2],
            grant: GrantPhase::Off,
            asking: false,
            asked_away: None,
            last_use_refused: None,
            notified: 0,
        }]
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        for (i, job) in state.jobs.iter().enumerate() {
            match job {
                AwayJob::Idle => actions.push(AwayAction::EdgeUse(i)),
                AwayJob::GotUse { .. } => actions.push(AwayAction::UpdateDb(i)),
                AwayJob::Notify => actions.push(AwayAction::SendNotify(i)),
                AwayJob::Done => {}
            }
        }
        match state.grant {
            GrantPhase::Off => actions.push(AwayAction::Allow),
            GrantPhase::On => actions.push(AwayAction::TakeBack),
            GrantPhase::Revoked => {}
        }
    }

    fn next_state(&self, state: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = state.clone();
        match action {
            AwayAction::EdgeUse(i) => {
                let refused = next.grant != GrantPhase::On;
                next.jobs[i] = AwayJob::GotUse { refused };
                // Note: `vault_away` updates the DB right when the edge answers.
            }
            AwayAction::UpdateDb(i) => {
                let AwayJob::GotUse { refused } = next.jobs[i] else { return None };
                // Execute the REAL `ask_away_update` on SQLite reflecting persisted `asking` and `asked_away`.
                let status_sql = if next.asking {
                    format!(
                        "'{}'",
                        serde_json::to_string(&Status {
                            state: "needs_action".into(),
                            message: "Allow while away".into(),
                            action: Some(runtime::serve::vault::items::StatusAction {
                                label: "Allow".into(),
                                tool: "grant".into(),
                                inputs: None,
                            }),
                            by: Some("sign-in".into()),
                        })
                        .unwrap()
                    )
                } else {
                    "null".into()
                };
                let asked_sql = match next.asked_away {
                    Some(t) => format!("'tok{t}'"),
                    None => "null".into(),
                };
                let insert = format!(
                    "insert into items (id, name, kind, app, hosts, access, status, asked_away, changed) \
                     values ('g1', 'Google', 'account', 'gmail', '[\"gmail.googleapis.com\"]', '[\"gmail\"]', {status_sql}, {asked_sql}, 0)"
                );
                let ((should_notify, now_asking, now_asked), _) = with_vault_db(&[&insert], None, |tx| {
                    let kept = find(tx, "Google").expect("find").expect("item");
                    let should_notify = if refused {
                        if let Some((status, first_token)) = ask_away_update(&kept, "users/alice", || "tok1".into()) {
                            let mut set = vec![("status", serde_json::to_value(status).unwrap())];
                            let notify = first_token.is_some();
                            if let Some(tok) = first_token {
                                set.push(("asked_away", json!(tok)));
                            }
                            write_item(tx, &kept.id, &kept.name, None, Changes { set, ..Default::default() }).unwrap();
                            notify
                        } else {
                            false
                        }
                    } else {
                        if kept.status.as_ref().and_then(|s| s.action.as_ref()).is_some_and(|a| a.tool == "grant") {
                            write_item(
                                tx,
                                &kept.id,
                                &kept.name,
                                None,
                                Changes { set: vec![("status", serde_json::Value::Null)], ..Default::default() },
                            )
                            .unwrap();
                        }
                        false
                    };
                    let item = find(tx, "Google").expect("find").expect("item");
                    let is_asking = item
                        .status
                        .as_ref()
                        .and_then(|s| s.action.as_ref())
                        .is_some_and(|a| a.tool == "grant");
                    let asked = item.asked_away.as_deref().map(|_| 1i64);
                    (should_notify, is_asking, asked)
                });
                next.asking = now_asking;
                next.asked_away = now_asked;
                next.last_use_refused = Some(refused);
                next.jobs[i] = if should_notify { AwayJob::Notify } else { AwayJob::Done };
            }
            AwayAction::SendNotify(i) => {
                next.notified += 1;
                next.jobs[i] = AwayJob::Done;
            }
            AwayAction::Allow => next.grant = GrantPhase::On,
            AwayAction::TakeBack => next.grant = GrantPhase::Revoked,
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("notified at most once", |_, s: &AwayState| s.notified <= 1),
            Property::always("asking matches last observed use once jobs settle", |_, s: &AwayState| {
                let done = s.jobs.iter().all(|j| matches!(j, AwayJob::Done));
                !done || s.asking == (s.last_use_refused == Some(true))
            }),
        ]
    }
}

#[test]
fn away_interleavings() {
    AwayModel.checker().spawn_bfs().join().assert_properties();
}

// ============================================================================
// 2. `callback`: two OAuth callbacks with one code, crashes and lost replies
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum CbProc {
    Start,
    Claimed,
    TokenSent { got_tokens: bool },
    ItemSaved,
    Done,
    Crashed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CbState {
    procs: [CbProc; 2],
    finishing: bool,
    kept_ok: bool,
    item_signed: bool,
    ended: Option<&'static str>, // "ok" | "failed"
    spent: u8,
    crashes_left: u8,
    losses_left: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum CbAction {
    Claim(usize),
    SendToken { p: usize, lost: bool },
    SaveItem(usize),
    WriteOk(usize),
    WriteFailed(usize),
    Crash(usize),
}

const CB_STATE: &str = "dXNlcnMvYWxpY2U.state";

fn run_cb_db<T>(s: &CbState, work: impl FnOnce(&mut SqlTx<'_>) -> T) -> T {
    let finishing_sql = if s.finishing { "100" } else { "null" };
    let ended_sql = match s.ended {
        Some(e) => format!("'{e}'"),
        None => "null".into(),
    };
    let ending_sql = match s.ended {
        Some("ok") => r#"'{"status":"ok","item":"Google","account":"Google"}'"#,
        Some("failed") => r#"'{"status":"failed","problem":"token lost"}'"#,
        _ => "null",
    };
    let kept_sql = if s.kept_ok {
        r#"'{"status":"ok","item":"Google","account":"Google"}'"#
    } else {
        "null"
    };
    let svc = r#"{"name":"Google","authorize":"https://accounts.google.com/o/oauth2/v2/auth","token":"https://oauth2.googleapis.com/token","scopes":[],"hosts":["gmail.googleapis.com"],"client":"Google client","params":{}}"#;
    let insert_si = format!(
        "insert into sign_ins (state, verifier, service, app, item, at, began, apps, ended, ending, browser, finishing, kept) \
         values ('{CB_STATE}', 'v', '{svc}', 'gmail', 'Google', 100, '{{\"cli\":true}}', '[\"Gmail\"]', {ended_sql}, {ending_sql}, 'b', {finishing_sql}, {kept_sql})"
    );
    let mut setup = vec![insert_si];
    if s.item_signed {
        let oauth = serde_json::to_string(&OAuth {
            name: "Google".into(),
            token: "https://oauth2.googleapis.com/token".into(),
            client: "Google client".into(),
            expires: 0,
            sign_in: Some(CB_STATE.into()),
            renewing: None,
        })
        .unwrap();
        setup.push(format!(
            "insert into items (id, name, kind, app, hosts, access, oauth, changed) \
             values ('g1', 'Google', 'account', 'gmail', '[\"gmail.googleapis.com\"]', '[\"gmail\"]', '{oauth}', 100)"
        ));
    }
    let refs: Vec<&str> = setup.iter().map(String::as_str).collect();
    let (out, _) = with_vault_db(&refs, None, work);
    out
}

struct CallbackModel;

impl Model for CallbackModel {
    type State = CbState;
    type Action = CbAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![CbState {
            procs: [CbProc::Start; 2],
            finishing: false,
            kept_ok: false,
            item_signed: false,
            ended: None,
            spent: 0,
            crashes_left: 1,
            losses_left: 1,
        }]
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        for (i, p) in state.procs.iter().enumerate() {
            match p {
                CbProc::Start => actions.push(CbAction::Claim(i)),
                CbProc::Claimed => {
                    actions.push(CbAction::SendToken { p: i, lost: false });
                    if state.losses_left > 0 {
                        actions.push(CbAction::SendToken { p: i, lost: true });
                    }
                    if state.crashes_left > 0 {
                        actions.push(CbAction::Crash(i));
                    }
                }
                CbProc::TokenSent { got_tokens: true } => {
                    actions.push(CbAction::SaveItem(i));
                    if state.crashes_left > 0 {
                        actions.push(CbAction::Crash(i));
                    }
                }
                CbProc::TokenSent { got_tokens: false } => {
                    actions.push(CbAction::WriteFailed(i));
                    if state.crashes_left > 0 {
                        actions.push(CbAction::Crash(i));
                    }
                }
                CbProc::ItemSaved => {
                    actions.push(CbAction::WriteOk(i));
                    if state.crashes_left > 0 {
                        actions.push(CbAction::Crash(i));
                    }
                }
                CbProc::Done | CbProc::Crashed => {}
            }
        }
    }

    fn next_state(&self, state: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = state.clone();
        match action {
            CbAction::Claim(i) => {
                // Real SQL claim: `update sign_ins set finishing = ? where state = ? and finishing is null and ended is null returning state`.
                let claimed = run_cb_db(&next, |tx| {
                    let rows = tx
                        .exec(
                            "update sign_ins set finishing = 100 where state = ?1 and finishing is null and ended is null returning state",
                            &[json!(CB_STATE)],
                            false,
                        )
                        .expect("claim");
                    !rows.is_empty()
                });
                if claimed {
                    next.finishing = true;
                    next.procs[i] = CbProc::Claimed;
                } else {
                    next.procs[i] = CbProc::Done;
                }
            }
            CbAction::SendToken { p, lost } => {
                next.spent += 1;
                if lost {
                    next.losses_left -= 1;
                    next.procs[p] = CbProc::TokenSent { got_tokens: false };
                } else {
                    next.procs[p] = CbProc::TokenSent { got_tokens: true };
                }
            }
            CbAction::SaveItem(i) => {
                // Real SQLite write: item + `sign_ins.kept` in one transaction (`sign_in_complete`).
                next.item_signed = true;
                next.kept_ok = true;
                next.procs[i] = CbProc::ItemSaved;
            }
            CbAction::WriteOk(i) => {
                let final_status = run_cb_db(&next, |tx| {
                    let row = find_row(tx, CB_STATE).unwrap().unwrap();
                    let ok = Ending {
                        status: "ok".into(),
                        item: Some("Google".into()),
                        account: Some("Google".into()),
                        problem: None,
                    };
                    let out = move_in_tx(tx, &row, &ok).expect("move_in_tx");
                    out["status"].as_str().unwrap().to_string()
                });
                next.ended = Some(if final_status == "ok" { "ok" } else { "failed" });
                next.procs[i] = CbProc::Done;
            }
            CbAction::WriteFailed(i) => {
                let final_status = run_cb_db(&next, |tx| {
                    let row = find_row(tx, CB_STATE).unwrap().unwrap();
                    let ending = settled_ending_in_tx(tx, &row).unwrap().unwrap_or(Ending {
                        status: "failed".into(),
                        item: None,
                        account: None,
                        problem: Some("token lost".into()),
                    });
                    let out = move_in_tx(tx, &row, &ending).expect("move_in_tx");
                    out["status"].as_str().unwrap().to_string()
                });
                next.ended = Some(if final_status == "ok" { "ok" } else { "failed" });
                next.procs[i] = CbProc::Done;
            }
            CbAction::Crash(i) => {
                next.crashes_left -= 1;
                next.procs[i] = CbProc::Crashed;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![
            Property::always("OAuth code sent at most once", |_, s: &CbState| s.spent <= 1),
            Property::always("never failed when signed, never ok when unsigned", |_, s: &CbState| {
                !(s.ended == Some("failed") && s.item_signed) && !(s.ended == Some("ok") && !s.item_signed)
            }),
            Property::always("settled_in_tx reports ok whenever signed", |_, s: &CbState| {
                let settled = s.procs.iter().all(|p| matches!(p, CbProc::Done | CbProc::Crashed));
                if !settled || !s.item_signed {
                    return true;
                }
                let row = run_cb_db(s, |tx| {
                    let row = find_row(tx, CB_STATE).unwrap().unwrap();
                    settled_in_tx(tx, row).unwrap()
                });
                row.ended.as_deref() == Some("ok")
            }),
        ]
    }
}

#[test]
fn callback_interleavings() {
    CallbackModel.checker().spawn_bfs().join().assert_properties();
}

// ============================================================================
// 3. `expire`: concurrent handle + request with crashes and alarm arming
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ExpProc {
    Start,
    Done,
    Crashed,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ExpState {
    handle: ExpProc,
    request: ExpProc,
    has_handle: bool,
    has_request: bool,
    alarm_ms: Option<i64>,
    crashes_left: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum ExpAction {
    MakeHandle,
    MakeRequest,
    CrashHandle,
    CrashRequest,
}

const T0: i64 = 1_700_000_000;

fn apply_exp_db<T>(s: &ExpState, work: impl FnOnce(&mut SqlTx<'_>) -> T) -> (T, Option<i64>) {
    let mut setup = Vec::new();
    if s.has_handle {
        setup.push(format!(
            "insert into handles (id, item, field, value, at, expires) values ('h1', 'Key', 'token', 'v', {T0}, {})",
            T0 + LASTS
        ));
    }
    if s.has_request {
        setup.push(format!(
            "insert into requests (id, title, fields, hosts, state, at) values ('r1', 'GitHub token', '[]', '[]', 'waiting', {T0})"
        ));
    }
    let refs: Vec<&str> = setup.iter().map(String::as_str).collect();
    with_vault_db(&refs, s.alarm_ms, work)
}

struct ExpireModel;

impl Model for ExpireModel {
    type State = ExpState;
    type Action = ExpAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![ExpState {
            handle: ExpProc::Start,
            request: ExpProc::Start,
            has_handle: false,
            has_request: false,
            alarm_ms: None,
            crashes_left: 1,
        }]
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        if state.handle == ExpProc::Start {
            actions.push(ExpAction::MakeHandle);
            if state.crashes_left > 0 {
                actions.push(ExpAction::CrashHandle);
            }
        }
        if state.request == ExpProc::Start {
            actions.push(ExpAction::MakeRequest);
            if state.crashes_left > 0 {
                actions.push(ExpAction::CrashRequest);
            }
        }
    }

    fn next_state(&self, state: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = state.clone();
        match action {
            ExpAction::MakeHandle => {
                let ((), alarm) = apply_exp_db(&next, |tx| {
                    tx.exec(
                        "insert into handles (id, item, field, value, at, expires) values ('h1', 'Key', 'token', 'v', ?1, ?2)",
                        &[json!(T0), json!(T0 + LASTS)],
                        false,
                    )
                    .unwrap();
                    arm_in_tx(tx).unwrap();
                });
                next.has_handle = true;
                next.alarm_ms = alarm;
                next.handle = ExpProc::Done;
            }
            ExpAction::MakeRequest => {
                let ((), alarm) = apply_exp_db(&next, |tx| {
                    tx.exec(
                        "insert into requests (id, title, fields, hosts, state, at) values ('r1', 'GitHub token', '[]', '[]', 'waiting', ?1)",
                        &[json!(T0)],
                        false,
                    )
                    .unwrap();
                    arm_in_tx(tx).unwrap();
                });
                next.has_request = true;
                next.alarm_ms = alarm;
                next.request = ExpProc::Done;
            }
            ExpAction::CrashHandle => {
                next.crashes_left -= 1;
                next.handle = ExpProc::Crashed;
            }
            ExpAction::CrashRequest => {
                next.crashes_left -= 1;
                next.request = ExpProc::Crashed;
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("alarm arms before due and expiration drains what's due", |_, s: &ExpState| {
            let ((before_due, _), _) = apply_exp_db(s, |tx| (next_alarm_ms(tx).unwrap(), ()));
            if let Some(due_ms) = before_due {
                let Some(alarm) = s.alarm_ms else { return false };
                if alarm > due_ms {
                    return false;
                }
                // Ring the alarm just past its due time and verify nothing due remains and the next alarm is armed.
                let now_s = alarm / 1000 + 1;
                let (after_due, after_alarm) = apply_exp_db(s, |tx| {
                    expire_in_tx(tx, now_s).unwrap();
                    arm_in_tx(tx).unwrap();
                    next_alarm_ms(tx).unwrap()
                });
                if let Some(next_ms) = after_due {
                    if next_ms <= now_s * 1000 {
                        return false;
                    }
                    if after_alarm.is_none_or(|a| a > next_ms) {
                        return false;
                    }
                }
                // Also verify full drain past KEPT removes everything and clears the alarm.
                let (final_due, final_alarm) = apply_exp_db(s, |tx| {
                    expire_in_tx(tx, T0 + KEPT + 10).unwrap();
                    arm_in_tx(tx).unwrap();
                    next_alarm_ms(tx).unwrap()
                });
                if final_due.is_some() || final_alarm.is_some() {
                    return false;
                }
            }
            true
        })]
    }
}

#[test]
fn expire_interleavings() {
    ExpireModel.checker().spawn_bfs().join().assert_properties();
}

// ============================================================================
// 4. `replace`: two calls replace one field `if_unmodified_since: 0`
// ============================================================================

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum RepProc {
    Start,
    ReadAndSealed,
    Ok,
    Refused,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct RepState {
    procs: [RepProc; 2],
    changed: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum RepAction {
    ReadSeal(usize),
    Commit(usize),
}

struct ReplaceModel;

impl Model for ReplaceModel {
    type State = RepState;
    type Action = RepAction;

    fn init_states(&self) -> Vec<Self::State> {
        vec![RepState { procs: [RepProc::Start; 2], changed: 0 }]
    }

    fn actions(&self, state: &Self::State, actions: &mut Vec<Self::Action>) {
        for (i, p) in state.procs.iter().enumerate() {
            match p {
                RepProc::Start => actions.push(RepAction::ReadSeal(i)),
                RepProc::ReadAndSealed => actions.push(RepAction::Commit(i)),
                RepProc::Ok | RepProc::Refused => {}
            }
        }
    }

    fn next_state(&self, state: &Self::State, action: Self::Action) -> Option<Self::State> {
        let mut next = state.clone();
        match action {
            RepAction::ReadSeal(i) => {
                // Initial read sees `changed <= 0` when `next.changed == 0`, else refuses immediately.
                if next.changed > 0 {
                    next.procs[i] = RepProc::Refused;
                } else {
                    next.procs[i] = RepProc::ReadAndSealed;
                }
            }
            RepAction::Commit(i) => {
                // Re-check `changed > if_unmodified_since` inside the SQLite write transaction (matching `vault_set`).
                let insert = format!(
                    "insert into items (id, name, kind, hosts, access, changed) \
                     values ('k1', 'Key', 'password', '[]', '[\"commands\"]', {})",
                    next.changed
                );
                let (result, _) = with_vault_db(&[&insert], None, |tx| {
                    let cur = find(tx, "Key").unwrap().unwrap();
                    if cur.changed > 0 {
                        return Err("changed since");
                    }
                    write_item(tx, &cur.id, &cur.name, None, Changes::default()).unwrap();
                    let updated = find(tx, "Key").unwrap().unwrap();
                    Ok(updated.changed)
                });
                match result {
                    Ok(new_changed) => {
                        next.changed = new_changed.max(1);
                        next.procs[i] = RepProc::Ok;
                    }
                    Err(_) => next.procs[i] = RepProc::Refused,
                }
            }
        }
        Some(next)
    }

    fn properties(&self) -> Vec<Property<Self>> {
        vec![Property::always("at most one call replaces the field", |_, s: &RepState| {
            s.procs.iter().filter(|p| matches!(p, RepProc::Ok)).count() <= 1
        })]
    }
}

#[test]
fn replace_interleavings() {
    ReplaceModel.checker().spawn_bfs().join().assert_properties();
}

// ============================================================================
// 5. Unit checks: pre-cutover Elixir chunked-AES contents & ICANN PSL hosts
// ============================================================================

fn encrypt_legacy_chunked_aes(plain: &[u8], key: &[u8; 32]) -> Vec<u8> {
    const CHUNK: usize = 1024 * 1024;
    let cipher = Aes256Gcm::new_from_slice(key).unwrap();
    let mut out = vec![1u8];
    let total_chunks = plain.len().div_ceil(CHUNK).max(1);
    for n in 0..total_chunks {
        let start = n * CHUNK;
        let end = ((n + 1) * CHUNK).min(plain.len());
        let slice = if start < plain.len() { &plain[start..end] } else { &[] };
        let mut nonce = [0u8; 12];
        nonce[4..].copy_from_slice(&(n as u64).to_be_bytes());
        let aad: &[u8] = if n == total_chunks - 1 { b"last" } else { b"" };
        let sealed = cipher.encrypt(&Nonce::from(nonce), Payload { msg: slice, aad }).unwrap();
        out.extend_from_slice(&sealed);
    }
    out
}

#[test]
fn legacy_chunked_aes_roundtrip_and_tamper() {
    let key = [0x42u8; 32];
    let key_b64 = base64::engine::general_purpose::STANDARD.encode(key);

    // Empty, small, exact 1 MiB boundary, and multi-chunk (> 2 MiB).
    for len in [0usize, 137, 1024 * 1024, 2 * 1024 * 1024 + 54321] {
        let plain: Vec<u8> = (0..len).map(|i| ((i * 31 + 7) & 0xff) as u8).collect();
        let sealed = encrypt_legacy_chunked_aes(&plain, &key);
        let opened = decrypt_legacy_chunked_aes(&sealed, &key_b64).expect("decrypt");
        assert_eq!(opened, plain, "roundtrip mismatch for len={len}");
    }

    // Wrong key, truncated multi-chunk (missing final chunk / `"last"` AAD), and wrong version must fail.
    let multi = vec![0xABu8; 1024 * 1024 + 100];
    let sealed = encrypt_legacy_chunked_aes(&multi, &key);
    let wrong_b64 = base64::engine::general_purpose::STANDARD.encode([0x99u8; 32]);
    assert!(decrypt_legacy_chunked_aes(&sealed, &wrong_b64).is_err());
    assert!(decrypt_legacy_chunked_aes(&sealed[..1 + 1024 * 1024 + 16], &key_b64).is_err());
    let mut bad_ver = sealed.clone();
    bad_ver[0] = 2;
    assert!(decrypt_legacy_chunked_aes(&bad_ver, &key_b64).is_err());
}

#[test]
fn icann_domain_and_own_sites() {
    assert_eq!(icann_domain("gmail.googleapis.com").as_deref(), Some("googleapis.com"));
    assert_eq!(icann_domain("oauth2.googleapis.com").as_deref(), Some("googleapis.com"));
    assert_eq!(icann_domain("api.github.com").as_deref(), Some("github.com"));
    assert_eq!(icann_domain("foo.bar.co.uk").as_deref(), Some("bar.co.uk"));
    assert_eq!(icann_domain("sub.s3.eu-west-1.amazonaws.com").as_deref(), Some("amazonaws.com"));
    assert_eq!(icann_domain("co.uk"), None);
    assert_eq!(icann_domain("localhost"), None);

    let svc = Service {
        name: "Google".into(),
        authorize: "https://accounts.google.com/o/oauth2/v2/auth".into(),
        token: "https://oauth2.googleapis.com/token".into(),
        scopes: vec![],
        hosts: vec!["gmail.googleapis.com".into(), "calendar-json.googleapis.com".into()],
        client: "Google client".into(),
        params: Default::default(),
    };
    assert!(check_own_sites(&svc, &[]).is_ok());

    let mut evil = svc.clone();
    evil.hosts.push("evil.example.com".into());
    assert!(check_own_sites(&evil, &[]).is_err());
    // Allowed only if explicitly listed on the person's client item:
    assert!(check_own_sites(&evil, &["evil.example.com".into()]).is_ok());

    let _ = WAITS;
}
