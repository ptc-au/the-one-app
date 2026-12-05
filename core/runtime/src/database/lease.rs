// @pure
//! A database's log and its lease, as step machines (`Database.Log`, `Database.Lease`).
//!
//! `log/<n>` holds what one write changed and the server that wrote it. Numbers have no gaps, and each entry is
//! written only if absent, so no two servers write the same number: writing the next number is the lease. The
//! server named in the newest entry holds it; one names nobody when its holder handed it on. `snapshot/<n>` is the
//! database as it was after entry `n`; the newest two are kept, and entries before the older one are removed once
//! `log/floor` says they may be. A write below the floor lands where nobody reads, so a write counts only where the
//! floor read after it isn't past it, and a read that finds the log's end only where the floor isn't past that end.
//!
//! A server whose holder didn't answer a call takes the lease over by writing the entry after the last it read,
//! naming itself, then reads the log, which says who holds it now: the entry number is the fencing token, so
//! whatever the old holder writes late is refused, and where something was logged after, the write is.
//!
//! Each conversation with the bucket is a machine: it's built with its first bucket call, then handed each answer
//! and gives the next call or what it came to. `storage.rs` makes the calls against the real bucket and copy;
//! `checks/database_lease.rs` makes them against a model bucket, in every interleaving, with the outside world as
//! opponent. Both run this code.

/// One log entry: who wrote it (`None` when the lease was handed on) and, for a transaction, what it changed.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Entry<P> {
    pub server: Option<String>,
    pub write: Option<P>,
}

impl<P> Entry<P> {
    pub fn lease(server: Option<String>) -> Self {
        Self { server, write: None }
    }
}

/// One call to the bucket (or, for `Restore`, from it into the copy).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Op<P> {
    /// List the snapshots' numbers: `Numbers`.
    Snapshots,
    /// Read `log/<n>`: `Entry`.
    Read(u64),
    /// Read `log/floor` (0 where absent): `Number`.
    Floor,
    /// Write `log/<n>` only if absent (`If-None-Match: *`): `Wrote` or `Exists`.
    Write(u64, Entry<P>),
    /// Make the copy the database as of snapshot `n` (empty for 0): `Done`, or `Absent` where it was removed.
    Restore(u64),
    /// Keep the copy as `snapshot/<n>`: `Done`.
    Keep(u64),
    /// Remove `snapshot/<n>`: `Done`.
    RemoveSnapshot(u64),
    /// Raise `log/floor` to at least `n`, only if it's still what was read (`If-Match`): `Number`, the floor now.
    RaiseFloor(u64),
    /// List the log entries' numbers: `Numbers`.
    Logs,
    /// Remove `log/<n>`: `Done`.
    RemoveLog(u64),
}

/// What a call came to. `Unreached` is any call the bucket didn't answer, whether or not it got there.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Answer<P> {
    Numbers(Vec<u64>),
    Entry(Option<Entry<P>>),
    Number(u64),
    Wrote,
    Exists,
    Done,
    Absent,
    Unreached,
}

/// A machine's next bucket call, or what it came to.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Next<P, R> {
    Call(Op<P>),
    Done(R),
}

/// A conversation with the bucket: handed each answer, it gives the next call or what it came to.
pub trait Machine<P> {
    type Out;
    fn step(&mut self, answer: Answer<P>) -> Next<P, Self::Out>;
}

/// Whether entry `number` may have been removed (`number < floor`).
pub fn gone(number: u64, floor: u64) -> bool {
    number < floor
}

/// Which entry to read the log after on opening: the kept copy's where it's not older than the newest snapshot.
pub fn from(kept: Option<u64>, snapshot: u64) -> u64 {
    match kept {
        Some(k) if k >= snapshot => k,
        _ => snapshot,
    }
}

/// What a caller asks a read to have seen (`_meta.session`), or the latest (a linearizable read).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Seen {
    Any,
    AtLeast(u64),
    Latest,
}

/// Whether a holder at `number` answers at once, or looks at the log's next entry first.
pub fn answers(number: u64, seen: Seen) -> bool {
    match seen {
        Seen::Any => true,
        Seen::AtLeast(n) => n <= number,
        Seen::Latest => false,
    }
}

/// How a call's data is wrapped: plain, or encrypted under the keys the call brings.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Codec {
    Plain,
    Encrypted { epoch: u64, key_id: u64 },
}

/// What a lease holding `held` does when a call brings `incoming`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum KeyDecision {
    /// The same artifact's keys, whichever epoch or copy: run the call under them and keep them.
    Brought,
    /// Plain against encrypted: close the database, and the call opens it again under its own.
    Other,
}

pub fn keys(incoming: &Codec, held: &Codec) -> KeyDecision {
    match (incoming, held) {
        (Codec::Encrypted { .. }, Codec::Encrypted { .. }) | (Codec::Plain, Codec::Plain) => KeyDecision::Brought,
        _ => KeyDecision::Other,
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Writing one entry
// ---------------------------------------------------------------------------------------------------------------

/// What writing an entry came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Wrote {
    /// It's the log's entry: answer the write.
    Logged,
    /// Another server wrote that number first, or it's below the floor: the lease is lost.
    Lost,
    /// The bucket didn't answer: whether it's in the log only the log says.
    Unreached,
}

/// Writes `log/<number>` if absent, then reads the floor (`Database.Log.write/3`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Write {
    number: u64,
    wrote: bool,
}

impl Write {
    pub fn new<P>(number: u64, entry: Entry<P>) -> (Self, Op<P>) {
        (Self { number, wrote: false }, Op::Write(number, entry))
    }
}

impl<P> Machine<P> for Write {
    type Out = Wrote;

    fn step(&mut self, answer: Answer<P>) -> Next<P, Wrote> {
        match (self.wrote, answer) {
            (false, Answer::Wrote) => {
                self.wrote = true;
                Next::Call(Op::Floor)
            }
            (false, Answer::Exists) => Next::Done(Wrote::Lost),
            (true, Answer::Number(floor)) if gone(self.number, floor) => Next::Done(Wrote::Lost),
            (true, Answer::Number(_)) => Next::Done(Wrote::Logged),
            _ => Next::Done(Wrote::Unreached),
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Looking at the next entry: a session or latest read, and a holder renewing
// ---------------------------------------------------------------------------------------------------------------

/// What a look at the entry after a holder's came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Checked {
    /// Nobody wrote after it: it still holds the lease, and its copy is the log's.
    Current,
    /// Another server wrote after it (or that entry is gone): it lost the lease.
    Lost,
    Unreached,
}

/// Reads `log/<number + 1>`, then the floor where it's absent (`Database.Log.next/2`).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Check {
    number: u64,
}

impl Check {
    pub fn new<P>(number: u64) -> (Self, Op<P>) {
        (Self { number }, Op::Read(number + 1))
    }
}

impl<P> Machine<P> for Check {
    type Out = Checked;

    fn step(&mut self, answer: Answer<P>) -> Next<P, Checked> {
        match answer {
            Answer::Entry(Some(_)) => Next::Done(Checked::Lost),
            Answer::Entry(None) => Next::Call(Op::Floor),
            Answer::Number(floor) if gone(self.number + 1, floor) => Next::Done(Checked::Lost),
            Answer::Number(_) => Next::Done(Checked::Current),
            _ => Next::Done(Checked::Unreached),
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Opening: reading the log, and taking the lease where it's free
// ---------------------------------------------------------------------------------------------------------------

/// What reading the log came to.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Looked<P> {
    /// This server holds the lease at `number`: its copy (the kept one where `kept`, else restored from the
    /// snapshot) with `entries` applied is the database.
    Hold { kept: bool, entries: Vec<Entry<P>>, number: u64 },
    /// `holder` holds it (`None`: nobody, and this server doesn't take), as of entry `number`.
    Follow { holder: Option<String>, number: u64 },
    Unreached,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum LookAt {
    Snapshots,
    Reading,
    Floor,
    Last,
    Taking(Write),
    Restoring,
}

/// Reads the log from the newest snapshot, or from the kept copy where it's newer (`Database.Lease`'s `read`):
/// holds the lease where the last entry names this server, takes it where the log is empty or handed on and this
/// server `takes`, and follows otherwise. Wherever the log moved on under it, it reads it again.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Look<P> {
    server: String,
    takes: bool,
    kept: Option<u64>,
    from: u64,
    entries: Vec<Entry<P>>,
    at: LookAt,
}

impl<P: Clone> Look<P> {
    pub fn new(server: impl Into<String>, takes: bool, kept: Option<u64>) -> (Self, Op<P>) {
        let look = Self { server: server.into(), takes, kept, from: 0, entries: Vec::new(), at: LookAt::Snapshots };
        (look, Op::Snapshots)
    }

    fn again(&mut self) -> Next<P, Looked<P>> {
        self.entries.clear();
        self.at = LookAt::Snapshots;
        Next::Call(Op::Snapshots)
    }

    fn uses_kept(&self) -> bool {
        self.kept == Some(self.from)
    }

    fn end(&self) -> u64 {
        self.from + self.entries.len() as u64
    }


    /// Whose the lease is by the last entry's `server` (`Rules.found/3`).
    fn found(&mut self, server: Option<String>) -> Next<P, Looked<P>> {
        match server {
            Some(s) if s == self.server => self.hold(),
            Some(holder) => Next::Done(Looked::Follow { holder: Some(holder), number: self.end() }),
            None if self.takes => {
                let (write, op) = Write::new(self.end() + 1, Entry::lease(Some(self.server.clone())));
                self.at = LookAt::Taking(write);
                Next::Call(op)
            }
            None => Next::Done(Looked::Follow { holder: None, number: self.end() }),
        }
    }

    fn hold(&mut self) -> Next<P, Looked<P>> {
        if self.uses_kept() {
            return self.held();
        }
        self.at = LookAt::Restoring;
        Next::Call(Op::Restore(self.from))
    }

    fn held(&mut self) -> Next<P, Looked<P>> {
        let (kept, number) = (self.uses_kept(), self.end());
        Next::Done(Looked::Hold { kept, entries: std::mem::take(&mut self.entries), number })
    }
}

impl<P: Clone> Machine<P> for Look<P> {
    type Out = Looked<P>;

    fn step(&mut self, answer: Answer<P>) -> Next<P, Looked<P>> {
        if matches!(answer, Answer::Unreached) {
            return Next::Done(Looked::Unreached);
        }
        if let LookAt::Taking(write) = &mut self.at {
            return match write.step(answer) {
                Next::Call(op) => Next::Call(op),
                Next::Done(Wrote::Logged) => {
                    self.entries.push(Entry::lease(Some(self.server.clone())));
                    self.hold()
                }
                Next::Done(Wrote::Lost) => self.again(),
                Next::Done(Wrote::Unreached) => Next::Done(Looked::Unreached),
            };
        }
        match (&self.at, answer) {
            (LookAt::Snapshots, Answer::Numbers(snapshots)) => {
                self.from = from(self.kept, snapshots.into_iter().max().unwrap_or(0));
                self.at = LookAt::Reading;
                Next::Call(Op::Read(self.from + 1))
            }
            (LookAt::Reading, Answer::Entry(Some(entry))) => {
                self.entries.push(entry);
                Next::Call(Op::Read(self.end() + 1))
            }
            (LookAt::Reading, Answer::Entry(None)) => {
                self.at = LookAt::Floor;
                Next::Call(Op::Floor)
            }
            (LookAt::Floor, Answer::Number(floor)) => {
                if gone(self.end() + 1, floor) {
                    return self.again();
                }
                match self.entries.last() {
                    Some(last) => {
                        let server = last.server.clone();
                        self.found(server)
                    }
                    None if self.from > 0 => {
                        self.at = LookAt::Last;
                        Next::Call(Op::Read(self.from))
                    }
                    None => self.found(None),
                }
            }
            (LookAt::Last, Answer::Entry(Some(entry))) => self.found(entry.server),
            (LookAt::Last, Answer::Entry(None)) if self.uses_kept() => {
                // A kept copy the log doesn't have the entry of is of a log that's gone since, as one brought back
                // from a backup older than it: it's thrown away, and the log read from its snapshot.
                self.kept = None;
                self.again()
            }
            (LookAt::Last, Answer::Entry(None)) => self.found(None),
            (LookAt::Restoring, Answer::Done) => self.held(),
            (LookAt::Restoring, Answer::Absent) => self.again(),
            _ => Next::Done(Looked::Unreached),
        }
    }}

// ---------------------------------------------------------------------------------------------------------------
// Snapshots and removing old entries
// ---------------------------------------------------------------------------------------------------------------

/// Pages logged since the last snapshot before another is taken, at the least.
pub const SNAPSHOT_LEAST_PAGES: u64 = 64;

/// Whether a holder that logged `logged` pages since the last snapshot of a database of `pages` pages keeps one.
pub fn snapshot_due(logged: u64, pages: u64) -> bool {
    logged >= pages && logged >= SNAPSHOT_LEAST_PAGES
}

/// Keeps the copy at entry `number` as a snapshot, removes the snapshots before the newest two, raises the floor to
/// the older of those, and removes the entries below the floor (`Database.Log.keep/3`). A server stopped partway
/// leaves the rest to the next snapshot's, and an entry written below the floor late is removed then too.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Compact {
    older: u64,
    removing: Vec<u64>,
    at: CompactAt,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum CompactAt {
    Keeping,
    Listing,
    RemovingSnapshots,
    Raising,
    ListingLog,
    RemovingLog,
}

impl Compact {
    pub fn new<P>(number: u64) -> (Self, Op<P>) {
        (Self { older: 0, removing: Vec::new(), at: CompactAt::Keeping }, Op::Keep(number))
    }

    fn remove<P>(&mut self) -> Option<Op<P>> {
        let n = self.removing.pop()?;
        Some(if self.at == CompactAt::RemovingSnapshots { Op::RemoveSnapshot(n) } else { Op::RemoveLog(n) })
    }
}

impl<P> Machine<P> for Compact {
    type Out = ();

    fn step(&mut self, answer: Answer<P>) -> Next<P, ()> {
        match (&self.at, answer) {
            (CompactAt::Keeping, Answer::Done) => {
                self.at = CompactAt::Listing;
                Next::Call(Op::Snapshots)
            }
            (CompactAt::Listing, Answer::Numbers(mut snapshots)) if snapshots.len() > 2 => {
                snapshots.sort_unstable();
                let kept = snapshots.split_off(snapshots.len() - 2);
                self.older = kept[0];
                self.removing = snapshots;
                self.at = CompactAt::RemovingSnapshots;
                Next::Call(self.remove().expect("more than two snapshots"))
            }
            (CompactAt::RemovingSnapshots, Answer::Done) => match self.remove() {
                Some(op) => Next::Call(op),
                None => {
                    self.at = CompactAt::Raising;
                    Next::Call(Op::RaiseFloor(self.older))
                }
            },
            (CompactAt::Raising, Answer::Number(floor)) => {
                self.older = floor;
                self.at = CompactAt::ListingLog;
                Next::Call(Op::Logs)
            }
            (CompactAt::ListingLog, Answer::Numbers(numbers)) => {
                self.removing = numbers.into_iter().filter(|n| gone(*n, self.older)).collect();
                self.at = CompactAt::RemovingLog;
                self.remove().map_or(Next::Done(()), Next::Call)
            }
            (CompactAt::RemovingLog, Answer::Done) => self.remove().map_or(Next::Done(()), Next::Call),
            // Two snapshots or fewer, or the bucket didn't answer: the next snapshot's compaction does the rest.
            _ => Next::Done(()),
        }
    }
}
