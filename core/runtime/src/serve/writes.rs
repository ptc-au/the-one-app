//! A write asked more than once is done once, by its idempotency key, as Stripe's API and the IETF's
//! `Idempotency-Key` header have one. A client says a key in the `_meta` of a `tools/call` (`idempotencyKey`), and the
//! same key each time it asks that call again: a page asks again after an error.
//!
//! A network has one server at a time, the active one, which the edge names in each epoch (`core/edge/relay/holder.ts`):
//! the Cloudflare server takes over only once the main one is gone. So the key lives on that server, with the write: in
//! its own SQLite file (`Store`), claimed just before the write runs, so a call that never began holds nothing, and
//! what it answered kept there before the answer goes out, for a day. Asked again, it answers what was kept, or, while
//! it runs, `ABORTED` (`WRITE_NOT_RUN`), which a page asks again after. A server that crashed as it ran one holds its
//! claim as it starts again: the write may have been done, so it isn't done again, as Stripe's isn't.
//!
//! A server runs a write only while the edge said it's the active one, within `LEASE` of sending the report it said
//! so in answer to (`presence.rs`). The edge moves the active server only once that one said it isn't ready, or said
//! nothing for `SILENT` (45 s, `core/edge/relay/presence.ts`), so a server that's cut off from the edge stops writing
//! before its replacement can start. A write it began meanwhile, and asked again of the replacement, is the one gap:
//! the replacement has no record of it, so a failover in the middle of a write may do it twice.
//!
//! What a tool that says `noStore` answers (an encrypted item) is kept only encrypted to the device that asked
//! (`client::sealed`), which its client opens (`opened` in `core/client/src/rpc.rs`); one from a browser keeps only
//! that it's done, which it's answered as an error, and its page reads again what it did.
//!
//! A key is `<milliseconds since 1970 when it was made>-<random>`, so what's past its day goes by its name alone.
use super::{Principal, Server};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long what a write answered is kept, in milliseconds.
pub const KEPT: u64 = 24 * 60 * 60 * 1000;

/// How long after sending the report the edge answered it's active in a server still runs writes: well within the
/// `SILENT` (45 s) after which the edge takes a server that said nothing as gone, and two reports' time (every 15 s).
pub const LEASE: Duration = Duration::from_secs(30);

/// Whether this server may run writes now.
#[derive(Debug)]
pub enum Lease {
    /// A server the edge doesn't reach through the network's tunnel, one alone in a network being built: there's no
    /// other.
    Always,
    /// One of a network's, which may be replaced: until when the edge's word that it's active lasts.
    Until(Option<Instant>),
}

/// The write keys this server holds, in its own SQLite file, and whether it may run writes.
pub struct Store {
    db: Mutex<rusqlite::Connection>,
    lease: Mutex<Lease>,
}

impl Store {
    /// The keys kept at `path`, for a server that may be replaced (`replaced`) or not.
    pub fn open(path: &std::path::Path, replaced: bool) -> anyhow::Result<Store> {
        let db = rusqlite::Connection::open(path)?;
        // What's committed survives the process stopping however it does, as the server's restart onto each build does.
        db.execute_batch(
            "pragma journal_mode = wal; pragma synchronous = normal;
             create table if not exists writes (key text primary key, record text not null);",
        )?;
        let lease = if replaced { Lease::Until(None) } else { Lease::Always };
        Ok(Store { db: Mutex::new(db), lease: Mutex::new(lease) })
    }

    /// Whether this server may run a write now.
    pub fn writing(&self) -> bool {
        match *self.lease.lock().unwrap() {
            Lease::Always => true,
            Lease::Until(until) => until.is_some_and(|until| Instant::now() < until),
        }
    }

    /// The edge said this server is active (`Some`, in answer to a report sent then) or isn't (`None`).
    pub fn active(&self, sent: Option<Instant>) {
        if let Lease::Until(until) = &mut *self.lease.lock().unwrap() {
            *until = sent.map(|sent| sent + LEASE);
        }
    }

    /// Claims `key` for `actor`'s call `asked`, made `now` (in milliseconds since 1970): what the server does with it.
    fn claim(&self, key: &str, actor: &str, asked: &str, now: u64) -> rusqlite::Result<Claim> {
        let mut db = self.db.lock().unwrap();
        let tx = db.transaction()?;
        tx.execute("delete from writes where key < ?1", [format!("{:013}", now.saturating_sub(KEPT))])?;
        let found: Option<String> =
            tx.query_row("select record from writes where key = ?1", [key], |row| row.get(0)).ok();
        let claim = match found.and_then(|record| serde_json::from_str::<Value>(&record).ok()) {
            Some(record) => claimed(Some(&record), actor, asked),
            None => {
                tx.execute("insert or replace into writes (key, record) values (?1, ?2)", [key, &running(actor, asked).to_string()])?;
                Claim::Run
            }
        };
        tx.commit()?;
        Ok(claim)
    }

    /// Keeps `record`, what a write answered, by its key.
    fn keep(&self, key: &str, record: &Value) -> rusqlite::Result<()> {
        self.db.lock().unwrap().execute("update writes set record = ?2 where key = ?1", [key, &record.to_string()])?;
        Ok(())
    }
}

/// What a server does with a write whose key it tried to claim.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Claim {
    /// Run it: the key is this call's.
    Run,
    /// Answer what was kept: a JSON-RPC response's `result` or `error`.
    Answer(Value),
    /// Answer it the `_meta.sealed` of a result, which only the device that asked opens.
    Sealed(String),
    /// Run nothing, and answer an error: its code (`google.rpc.Code`), its reason and why.
    NotRun(u32, &'static str, String),
}

/// What's kept of a write as it starts running, for `actor`'s call `asked` (`asked`).
pub fn running(actor: &str, asked: &str) -> Value {
    json!({ "actor": actor, "asked": asked, "status": "running" })
}

/// What's kept of a write once it's answered: the response's `result` or `error` (`answered`), or where it's a secret,
/// that encrypted to the device that asked (`sealed`), or nothing more than that it's done.
pub fn done(actor: &str, asked: &str, answered: Option<Value>, sealed: Option<String>) -> Value {
    let mut record = json!({ "actor": actor, "asked": asked, "status": "done" });
    if let Some(answered) = answered {
        record["answered"] = answered;
    }
    if let Some(sealed) = sealed {
        record["sealed"] = json!(sealed);
    }
    record
}

/// What a claim that found `record` there does, for `actor`'s call `asked`. `None` where there's nothing: the claim
/// was made.
pub fn claimed(record: Option<&Value>, actor: &str, asked: &str) -> Claim {
    let Some(record) = record else { return Claim::Run };
    if record["actor"] != actor || record["asked"] != asked {
        let why = "This idempotency key was said for another call: say a new one for each call.";
        return Claim::NotRun(3, "IDEMPOTENCY_KEY_REUSED", why.into());
    }
    if record["status"] != "done" {
        let why = "This is taking longer than usual. It's done only once, so look again in a moment rather than doing it again.";
        return Claim::NotRun(10, "WRITE_NOT_RUN", why.into());
    }
    if let Some(sealed) = record["sealed"].as_str() {
        return Claim::Sealed(sealed.into());
    }
    if record["answered"].is_object() {
        return Claim::Answer(record["answered"].clone());
    }
    Claim::NotRun(9, "WRITE_DONE", "This was done already. Look again to see it.".into())
}

/// When a key was made, in milliseconds since 1970, where it's one: 13 digits, a `-`, then 16 to 64 of base64url.
pub fn made(key: &str) -> Option<u64> {
    let (made, random) = key.split_once('-')?;
    let fine = made.len() == 13
        && made.bytes().all(|b| b.is_ascii_digit())
        && (16..=64).contains(&random.len())
        && random.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    fine.then(|| made.parse().ok()).flatten()
}

/// A write a `tools/call` is, where its request says a key.
pub struct Write {
    key: String,
    actor: String,
    asked: String,
    /// Whether what it answers is a secret, kept only encrypted to the device that asked.
    secret: bool,
    /// The device that asked and its X-Wing key, where it opens what's kept sealed (not a browser).
    to: Option<(String, Option<String>)>,
}

impl Server {
    /// The write `params`' call is, where it says a key and its tool neither only reads nor says it's idempotent.
    pub(super) fn write(&self, params: &Value, who: &Principal) -> Option<Write> {
        let key = params["_meta"]["idempotencyKey"].as_str()?;
        let name = params["name"].as_str().unwrap_or_default();
        let (reads, secret) = if super::tools::has(name) {
            (super::tools::read_only(name), false)
        } else {
            let (app, tool) = self.of(name)?;
            match app.tool(&tool) {
                Some(def) => (def["kind"] == "query" || def["idempotent"] == true, def["noStore"] == true),
                // A screen only shows.
                None => (true, false),
            }
        };
        if reads {
            return None;
        }
        let device = who.caller["device"].as_str().filter(|_| who.caller["client"]["web"] != true);
        Some(Write {
            key: key.into(),
            actor: who.actor.clone().unwrap_or_default(),
            // What it asks, hashed: a key said again for another call isn't its own.
            asked: crate::database::format::writes_asked_hash(name, &params["arguments"]),
            secret,
            to: device.map(|d| (d.to_string(), who.caller["xWing"].as_str().map(String::from))),
        })
    }

    /// Answers `write`, asked by request `id`, once per key: running `answer`, the JSON-RPC response, where it's the
    /// first, and otherwise what it answered then.
    pub(super) async fn keyed(
        self: &Arc<Self>,
        id: &Value,
        write: Write,
        answer: impl Future<Output = Value>,
    ) -> Value {
        let not_run = |code: u32, reason: &str, why: &str| {
            json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": why, "data": crate::mcp::status(code, why, Some(reason)) } })
        };
        if made(&write.key).is_none() {
            let why = "An idempotency key is when it was made, in milliseconds since 1970 (13 digits), a -, and 16 to 64 random letters, digits, - or _.";
            return not_run(3, "INVALID_PARAMS", why);
        }
        if !self.writes.writing() {
            let why = "This server isn't the network's active one now, so it runs no write. Ask again in a moment.";
            return not_run(14, "WRITE_NOT_RUN", why);
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let claim = match self.writes.claim(&write.key, &write.actor, &write.asked, now) {
            Ok(claim) => claim,
            Err(why) => return not_run(14, "WRITE_NOT_RUN", &format!("This wasn't done, as its idempotency key couldn't be kept: {why}")),
        };
        match claim {
            Claim::Run => {}
            Claim::Answer(kept) => {
                let mut response = json!({ "jsonrpc": "2.0", "id": id });
                for (part, value) in kept.as_object().into_iter().flatten() {
                    response[part] = value.clone();
                }
                return response;
            }
            Claim::Sealed(sealed) => {
                return json!({ "jsonrpc": "2.0", "id": id, "result": { "content": [], "_meta": { "sealed": sealed } } });
            }
            Claim::NotRun(code, reason, why) => return not_run(code, reason, &why),
        }
        let response = answer.await;
        let mut answered = serde_json::Map::new();
        for part in ["result", "error"] {
            if let Some(value) = response.get(part) {
                answered.insert(part.into(), value.clone());
            }
        }
        let answered = Value::Object(answered);
        let sealed = write.secret.then_some(write.to.as_ref()).flatten().and_then(|(device, x_wing)| {
            let to: iroh::PublicKey = device.parse().ok()?;
            let about = format!("one/writes/1/answer\n{}", write.key);
            let sealed = client::sealed::seal(&to, x_wing.as_deref(), &about, answered.to_string().as_bytes()).ok()?;
            use base64::Engine;
            Some(base64::engine::general_purpose::STANDARD.encode(sealed))
        });
        let record = done(&write.actor, &write.asked, (!write.secret).then_some(answered), sealed);
        // Kept before it's answered, so asked again it's answered this.
        if let Err(why) = self.writes.keep(&write.key, &record) {
            eprintln!("runtime: what a write answered wasn't kept, so asked again it says it's still running: {why}");
        }
        response
    }
}
