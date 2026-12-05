// @pure
//! Pure lease rules and step machine for one database (`Database.Lease` + `Database.Lease.Rules`).
//! No clock, no randomness, no I/O: every decision is a plain function of what was read from the log and peers,
//! so Stateright checks it in every interleaving (`checks/database_lease.rs`, `checks/database_keys.rs`).
use crate::database::placement;
use std::collections::VecDeque;

/// Metadata of a log entry: only whom it names (`None` for a hand-on entry).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct EntryMeta {
    pub server: Option<String>,
}

/// Why a follower's call wasn't run by the holder it followed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum TakeWhy {
    /// Neither this server nor another (or the relay) reached the holder.
    Unanswered,
    /// This server couldn't reach the holder and had no other server to ask (relay unknown).
    Alone,
    /// The relay still reaches the holder, and no other server could be asked.
    Relayed,
    /// The holder answered that it would forward the call in turn (forwarding loop).
    CannotRun,
    /// Placement says the holder isn't ready and another server is.
    Unready,
    /// No other ready server ran the call after this server passed it on.
    Unrun,
}

/// Whether this server is allowed to take a lease, or why not.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Takes {
    Yes,
    NotUp,
    NotActive,
    Stopping,
}

/// Outcome of reading the log's last entry (`found`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Found {
    Take,
    Hold,
    Follow(Option<String>),
}

/// Why a server refused to take a lease on takeover.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum RefuseReason {
    NotUp,
    NotActive,
    Stopping,
    Failed,
    Connected,
}

/// Outcome of reading the log after a follower couldn't run a call on the holder (`taken`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Taken {
    Take,
    Follow(String),
    Look,
    Refused(RefuseReason),
}

/// Caller's read consistency requirement (`_meta.session` or linearizable `latest`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ReadConsistency {
    Any,
    AtLeast(u64),
    Latest,
}

/// Whether a read transaction can be answered from the local copy now or must check the log's next entry first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ReadPlan {
    Now,
    Look,
}

/// Result of reading the log's next entry (`Log.next`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum NextEntry {
    Free,
    Entry(EntryMeta),
    Gone,
    Unreached,
}

/// Result of a linearizable / session catch-up check (`caught_up`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum CaughtUp {
    Current,
    Lost,
    Unreached,
}

/// Result of a background renewal check (`renewed`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Renewed {
    Unreached,
    Stale,
    Free,
    Writing,
    Lost,
}

/// Per-call codec descriptor for an artifact (plain or encrypted with an epoch and key identity).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Codec {
    Plain,
    Encrypted { epoch: u64, key_id: u64 },
}

/// What a lease holding `held` does when a call brings `incoming` codec.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum KeyDecision {
    /// Same artifact's encryption keys: run the call under `incoming` and keep `incoming`.
    Brought,
    /// Different codec (e.g. Plain <-> Encrypted): close the lease and let the next call reopen it.
    Other,
}

// ---------------------------------------------------------------------------
// Pure rules (exact behaviour of `Database.Lease.Rules`)
// ---------------------------------------------------------------------------

/// Whose the lease is by the log's last entry (`None` for an empty log).
pub fn found(last: Option<&EntryMeta>, server: &str, takes: bool) -> Found {
    match last.and_then(|e| e.server.as_deref()) {
        None => {
            if takes {
                Found::Take
            } else {
                Found::Follow(None)
            }
        }
        Some(s) if s == server => Found::Hold,
        Some(other) => Found::Follow(Some(other.to_string())),
    }
}

/// What a follower of `holder` does after `holder` didn't run a call (`why`) and it read `entries` after its last known number.
pub fn taken(entries: &[EntryMeta], holder: Option<&str>, why: TakeWhy, server: &str, takes: Takes, failed: bool) -> Taken {
    match entries.last() {
        // Nothing new in the log while following a known holder.
        None if holder.is_some() => match takes {
            Takes::NotUp => Taken::Refused(RefuseReason::NotUp),
            Takes::NotActive => Taken::Refused(RefuseReason::NotActive),
            Takes::Stopping => Taken::Refused(RefuseReason::Stopping),
            Takes::Yes if failed => Taken::Refused(RefuseReason::Failed),
            Takes::Yes if why == TakeWhy::Relayed => Taken::Refused(RefuseReason::Connected),
            Takes::Yes => Taken::Take,
        },
        // Empty log or last entry handed the lease on (`server: None`).
        None | Some(EntryMeta { server: None }) => {
            let blocked_by_takes = match takes {
                Takes::Yes => false,
                Takes::Stopping | Takes::NotActive => true,
                Takes::NotUp => why != TakeWhy::Unrun,
            };
            if blocked_by_takes {
                return Taken::Refused(match takes {
                    Takes::NotUp => RefuseReason::NotUp,
                    Takes::NotActive => RefuseReason::NotActive,
                    Takes::Stopping => RefuseReason::Stopping,
                    Takes::Yes => unreachable!(),
                });
            }
            if failed {
                Taken::Refused(RefuseReason::Failed)
            } else {
                Taken::Take
            }
        }
        Some(EntryMeta { server: Some(other) }) if other != server => Taken::Follow(other.clone()),
        Some(EntryMeta { server: Some(_) }) => Taken::Look,
    }
}

/// Which log entry to read from when opening the database: the kept local copy's number if `>= snapshot`, else `snapshot`.
pub fn from(kept: Option<u64>, snapshot: u64) -> u64 {
    match kept {
        Some(k) if k >= snapshot => k,
        _ => snapshot,
    }
}

/// Whether entry `number` may have been removed by compaction (`number < floor`).
pub fn gone(number: u64, floor: u64) -> bool {
    number < floor
}

/// Whether a holding server at `number` can answer a read immediately or must check the next log entry first.
pub fn answers(number: u64, consistency: ReadConsistency) -> ReadPlan {
    match consistency {
        ReadConsistency::Any => ReadPlan::Now,
        ReadConsistency::Latest => ReadPlan::Look,
        ReadConsistency::AtLeast(at_least) if at_least <= number => ReadPlan::Now,
        ReadConsistency::AtLeast(_) => ReadPlan::Look,
    }
}

/// What a look at the next log entry found for a holding server not currently writing.
pub fn caught_up(next: &NextEntry) -> CaughtUp {
    match next {
        NextEntry::Free => CaughtUp::Current,
        NextEntry::Unreached => CaughtUp::Unreached,
        NextEntry::Entry(_) | NextEntry::Gone => CaughtUp::Lost,
    }
}

/// What a background renewal look (begun when the server was at `at_number`) found.
pub fn renewed(at_number: u64, next: &NextEntry, now_number: u64, server: &str, writing: bool) -> Renewed {
    if matches!(next, NextEntry::Unreached) {
        return Renewed::Unreached;
    }
    if at_number != now_number {
        return Renewed::Stale;
    }
    match next {
        NextEntry::Free => Renewed::Free,
        NextEntry::Entry(EntryMeta { server: Some(s) }) if s == server && writing => Renewed::Writing,
        _ => Renewed::Lost,
    }
}

/// What a lease holding `held` does when a call brings `incoming` codec.
pub fn keys(incoming: &Codec, held: &Codec) -> KeyDecision {
    match (incoming, held) {
        (Codec::Encrypted { .. }, Codec::Encrypted { .. }) => KeyDecision::Brought,
        (Codec::Plain, Codec::Plain) => KeyDecision::Brought,
        _ => KeyDecision::Other,
    }
}

// ---------------------------------------------------------------------------
// Pure step machine (`LeaseMachine`) for driving one database actor's lease
// ---------------------------------------------------------------------------

/// Minimum pages logged since the last snapshot before taking a new one (or vacuuming).
pub const SNAPSHOT_LEAST_PAGES: u64 = 64;

pub type CallId = u64;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum LeaseState {
    Looking,
    Unreached,
    Following(Option<String>),
    Holding,
    Writing { call: CallId, pages: u64, size: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum WriteOutcome {
    Ok,
    Exists,
    Gone,
    Unreached,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum LeaseEvent {
    /// Initial or retry look completed with the log's end (`number`) and last entry.
    LookDone { number: u64, last: Option<EntryMeta>, takes: bool },
    /// Look could not reach the bucket.
    LookUnreached,
    /// Take-over write completed.
    TakeDone { outcome: WriteOutcome, number: u64 },
    /// A call arrived (read/write transaction) with its codec and read consistency.
    Call { id: CallId, codec: Codec, consistency: ReadConsistency },
    /// Local SQLite transaction finished; `pages == 0` means read-only.
    TxDone { id: CallId, pages: u64, size: u64 },
    /// Bucket write for the in-flight write transaction finished.
    WriteDone(WriteOutcome),
    /// Bucket write timed out: answer ambiguous and throw away copy.
    WriteTimeout,
    /// Follower take-over request after `holder` didn't run a call.
    TakeOver {
        id: CallId,
        holder: Option<String>,
        why: TakeWhy,
        entries: Vec<EntryMeta>,
        takes: Takes,
        failed: bool,
    },
    /// Background renewal check returned.
    RenewDone { at_number: u64, next: NextEntry },
    /// Server readiness or peer presence changed.
    PresenceChanged { servers: Vec<String>, ready: Vec<String>, returning: Vec<String> },
    /// Server is stopping cleanly (`returning` true when next build takes over by same key).
    Stopping { returning: bool },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum LeaseAction {
    /// Read the log from snapshot/kept copy.
    ReadLog,
    /// Write a lease-claim entry (`server: Some(self)`) at `number`.
    WriteClaim { number: u64 },
    /// Write the transaction's pages at `number`.
    WriteLog { number: u64 },
    /// Write a hand-on entry (`server: None`) at `number`.
    WriteHandOn { number: u64 },
    /// Open (or reopen) the local SQLite copy at `number`.
    OpenCopy { number: u64 },
    /// Close local SQLite copy (`keep: true` syncs and keeps `kept-<number>` on disk).
    CloseCopy { keep: bool },
    /// Run the transaction on the writer connection (`check_next`: verify `log/<number+1>` is free first).
    RunTx { id: CallId, check_next: bool, read_only_conn: bool },
    /// Reply to a call with its outcome.
    Reply { id: CallId, reply: LeaseReply },
    /// Trigger a snapshot (and vacuum first if bloated) after `number`.
    MaybeSnapshot { number: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum LeaseReply {
    Ok { number: u64 },
    HeldBy(Option<String>),
    Unreached,
    Ambiguous,
    CodecChanged,
    Refused(RefuseReason),
    TakeOverOk,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct LeaseMachine {
    pub server: String,
    pub state: LeaseState,
    pub codec: Codec,
    pub number: u64,
    pub logged: u64,
    pub pages: u64,
    pub postponed: VecDeque<(CallId, Codec, ReadConsistency)>,
}

impl LeaseMachine {
    pub fn new(server: impl Into<String>, codec: Codec) -> Self {
        Self {
            server: server.into(),
            state: LeaseState::Looking,
            codec,
            number: 0,
            logged: 0,
            pages: 0,
            postponed: VecDeque::new(),
        }
    }

    pub fn step(&mut self, event: LeaseEvent) -> Vec<LeaseAction> {
        let mut out = Vec::new();
        match event {
            LeaseEvent::LookDone { number, last, takes } => {
                self.number = number;
                match found(last.as_ref(), &self.server, takes) {
                    Found::Take => {
                        out.push(LeaseAction::WriteClaim { number: number + 1 });
                    }
                    Found::Hold => {
                        self.state = LeaseState::Holding;
                        out.push(LeaseAction::OpenCopy { number });
                        self.drain_postponed(&mut out);
                    }
                    Found::Follow(holder) => {
                        self.state = LeaseState::Following(holder.clone());
                        for (id, _, _) in self.postponed.drain(..) {
                            out.push(LeaseAction::Reply { id, reply: LeaseReply::HeldBy(holder.clone()) });
                        }
                    }
                }
            }
            LeaseEvent::LookUnreached => {
                self.state = LeaseState::Unreached;
                for (id, _, _) in self.postponed.drain(..) {
                    out.push(LeaseAction::Reply { id, reply: LeaseReply::Unreached });
                }
            }
            LeaseEvent::TakeDone { outcome, number } => match outcome {
                WriteOutcome::Ok => {
                    self.number = number;
                    self.logged += 1;
                    self.state = LeaseState::Holding;
                    out.push(LeaseAction::OpenCopy { number });
                    self.drain_postponed(&mut out);
                }
                WriteOutcome::Exists | WriteOutcome::Gone => {
                    self.state = LeaseState::Looking;
                    out.push(LeaseAction::ReadLog);
                }
                WriteOutcome::Unreached => {
                    self.state = LeaseState::Unreached;
                    for (id, _, _) in self.postponed.drain(..) {
                        out.push(LeaseAction::Reply { id, reply: LeaseReply::Unreached });
                    }
                }
            },
            LeaseEvent::Call { id, codec, consistency } => {
                if codec != self.codec {
                    match keys(&codec, &self.codec) {
                        KeyDecision::Brought => self.codec = codec.clone(),
                        KeyDecision::Other => {
                            if matches!(self.state, LeaseState::Writing { .. }) {
                                self.postponed.push_back((id, codec, consistency));
                                return out;
                            }
                            out.push(LeaseAction::CloseCopy { keep: matches!(self.state, LeaseState::Holding) });
                            out.push(LeaseAction::Reply { id, reply: LeaseReply::CodecChanged });
                            return out;
                        }
                    }
                }
                self.dispatch_call(id, codec, consistency, &mut out);
            }
            LeaseEvent::TxDone { id, pages, size } => {
                if pages == 0 {
                    out.push(LeaseAction::Reply { id, reply: LeaseReply::Ok { number: self.number } });
                } else {
                    self.state = LeaseState::Writing { call: id, pages, size };
                    out.push(LeaseAction::WriteLog { number: self.number + 1 });
                }
            }
            LeaseEvent::WriteDone(outcome) => {
                let LeaseState::Writing { call, pages, size } = self.state else {
                    return out;
                };
                match outcome {
                    WriteOutcome::Ok => {
                        self.number += 1;
                        self.logged += pages;
                        self.pages = size;
                        self.state = LeaseState::Holding;
                        out.push(LeaseAction::Reply { id: call, reply: LeaseReply::Ok { number: self.number } });
                        if self.logged >= self.pages && self.logged >= SNAPSHOT_LEAST_PAGES {
                            self.logged = 0;
                            out.push(LeaseAction::MaybeSnapshot { number: self.number });
                        }
                        self.drain_postponed(&mut out);
                    }
                    WriteOutcome::Exists | WriteOutcome::Gone => {
                        self.state = LeaseState::Looking;
                        out.push(LeaseAction::CloseCopy { keep: false });
                        out.push(LeaseAction::Reply { id: call, reply: LeaseReply::HeldBy(None) });
                        out.push(LeaseAction::ReadLog);
                    }
                    WriteOutcome::Unreached => {
                        self.state = LeaseState::Looking;
                        out.push(LeaseAction::CloseCopy { keep: false });
                        out.push(LeaseAction::Reply { id: call, reply: LeaseReply::Ambiguous });
                        out.push(LeaseAction::ReadLog);
                    }
                }
            }
            LeaseEvent::WriteTimeout => {
                if let LeaseState::Writing { call, .. } = self.state {
                    self.state = LeaseState::Looking;
                    out.push(LeaseAction::CloseCopy { keep: false });
                    out.push(LeaseAction::Reply { id: call, reply: LeaseReply::Ambiguous });
                    out.push(LeaseAction::ReadLog);
                }
            }
            LeaseEvent::TakeOver { id, holder, why, entries, takes, failed } => {
                let new_number = self.number + entries.len() as u64;
                self.number = new_number;
                match taken(&entries, holder.as_deref(), why, &self.server, takes, failed) {
                    Taken::Take => {
                        self.state = LeaseState::Looking;
                        out.push(LeaseAction::WriteClaim { number: new_number + 1 });
                        out.push(LeaseAction::Reply { id, reply: LeaseReply::TakeOverOk });
                    }
                    Taken::Follow(other) => {
                        self.state = LeaseState::Following(Some(other));
                        out.push(LeaseAction::Reply { id, reply: LeaseReply::TakeOverOk });
                    }
                    Taken::Look => {
                        self.state = LeaseState::Looking;
                        out.push(LeaseAction::ReadLog);
                        out.push(LeaseAction::Reply { id, reply: LeaseReply::TakeOverOk });
                    }
                    Taken::Refused(reason) => {
                        out.push(LeaseAction::Reply { id, reply: LeaseReply::Refused(reason) });
                    }
                }
            }
            LeaseEvent::RenewDone { at_number, next } => {
                let writing = matches!(self.state, LeaseState::Writing { .. });
                if matches!(self.state, LeaseState::Holding | LeaseState::Writing { .. })
                    && renewed(at_number, &next, self.number, &self.server, writing) == Renewed::Lost
                {
                    if let LeaseState::Writing { call, .. } = self.state {
                        out.push(LeaseAction::Reply { id: call, reply: LeaseReply::HeldBy(None) });
                    }
                    self.state = LeaseState::Looking;
                    out.push(LeaseAction::CloseCopy { keep: false });
                    out.push(LeaseAction::ReadLog);
                }
            }
            LeaseEvent::PresenceChanged { servers, ready, returning } => {
                if matches!(self.state, LeaseState::Holding)
                    && placement::yields(&servers, &ready, &returning, &self.server)
                {
                    self.state = LeaseState::Following(None);
                    out.push(LeaseAction::CloseCopy { keep: true });
                    out.push(LeaseAction::WriteHandOn { number: self.number + 1 });
                }
            }
            LeaseEvent::Stopping { returning } => {
                let was_holding = matches!(self.state, LeaseState::Holding);
                let was_active = matches!(self.state, LeaseState::Holding | LeaseState::Writing { .. });
                if let LeaseState::Writing { call, .. } = self.state {
                    out.push(LeaseAction::Reply { id: call, reply: LeaseReply::Ambiguous });
                }
                self.state = LeaseState::Following(None);
                out.push(LeaseAction::CloseCopy { keep: was_holding });
                if was_active && !returning {
                    out.push(LeaseAction::WriteHandOn { number: self.number + 1 });
                }
            }
        }
        out
    }

    fn dispatch_call(&mut self, id: CallId, codec: Codec, consistency: ReadConsistency, out: &mut Vec<LeaseAction>) {
        match &self.state {
            LeaseState::Looking => self.postponed.push_back((id, codec, consistency)),
            LeaseState::Unreached => out.push(LeaseAction::Reply { id, reply: LeaseReply::Unreached }),
            LeaseState::Following(holder) => {
                out.push(LeaseAction::Reply { id, reply: LeaseReply::HeldBy(holder.clone()) });
            }
            LeaseState::Holding => {
                let check_next = answers(self.number, consistency) == ReadPlan::Look;
                out.push(LeaseAction::RunTx { id, check_next, read_only_conn: false });
            }
            LeaseState::Writing { .. } => {
                if answers(self.number, consistency) == ReadPlan::Look {
                    self.postponed.push_back((id, codec, consistency));
                } else {
                    out.push(LeaseAction::RunTx { id, check_next: false, read_only_conn: true });
                }
            }
        }
    }

    fn drain_postponed(&mut self, out: &mut Vec<LeaseAction>) {
        let pending: Vec<_> = self.postponed.drain(..).collect();
        for (id, codec, consistency) in pending {
            self.dispatch_call(id, codec, consistency, out);
        }
    }
}
