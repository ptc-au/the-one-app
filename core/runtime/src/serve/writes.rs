//! A write asked more than once is done once, by its idempotency key, as Stripe's API and the IETF's
//! `Idempotency-Key` header have one. A client says a key in the `_meta` of a `tools/call` (`idempotencyKey`), and the
//! same key each time it asks that call again: a page asks again after an error.
//!
//! A network has one server at a time, the active one, which the edge names in each epoch (`core/edge/relay/holder.ts`):
//! the Cloudflare server takes over only once the main one is gone. A key is kept with the write, in the actor's
//! `writes` Actor database (`SCHEMA`), which lives in the bucket like any other (`database::lease`), so the next active
//! server finds it, and the server's own disk being wiped loses nothing. It's claimed just before the write runs, so a
//! call that never began holds nothing, and what it answered is kept there before the answer goes out, for a day. Asked
//! again, it answers what was kept, or, while it runs, `ABORTED` (`WRITE_NOT_RUN`), which a page asks again after. A
//! server that crashed as it ran one holds its claim as another starts: the write may have been done, so it isn't done
//! again, as Stripe's isn't.
//!
//! A server runs a write only while it's the active one (`ActorHost::active`), and a claim is a commit to that database,
//! which the log's entry number fences: a server that lost the database's lease can't claim or keep, so it runs
//! nothing and answers an error rather than waiting for a lease it can't have. A write that began on a server
//! before it lost the lease can't keep its answer, so asked again of the replacement it says it's still running, and
//! isn't done twice.
//!
//! What a tool that says `noStore` answers (an encrypted item) is kept only encrypted to the device that asked
//! (`client::sealed`), which its client opens (`opened` in `core/client/src/rpc.rs`); one from a browser keeps only
//! that it's done, which it's answered as an error, and its page reads again what it did.
//!
//! A key is `<milliseconds since 1970 when it was made>-<random>`, so what's past its day goes by its name alone.
use super::{Principal, Server};
use serde_json::{Value, json};
use crate::actor::{ActorHost, ActorId};
use crate::database::bucket::Codec;
use crate::database::lease::Seen;
use crate::database::storage::SqlTx;
use std::sync::Arc;

/// How long what a write answered is kept, in milliseconds.
pub const KEPT: u64 = 24 * 60 * 60 * 1000;

/// The migrations of a `writes` database, one per actor (`ActorId`: app `writes`, key the actor).
const SCHEMA: [&str; 1] = ["create table writes (key text primary key, record text not null)"];

/// Runs `work` on `actor`'s `writes` database in one transaction, in the bucket as the Actor databases are, so what it
/// keeps is there for whichever server is active next.
fn in_db<T>(
    actors: &ActorHost,
    actor: &str,
    mut work: impl FnMut(&mut SqlTx<'_>) -> anyhow::Result<T>,
) -> Result<T, String> {
    let id = ActorId::new("writes", if actor.is_empty() { "network" } else { actor });
    actors.call(&id, &Codec::Plain, &SCHEMA, Seen::Any, &mut work).map(|(value, _)| value).map_err(|e| e.to_string())
}

/// Claims `key` for `actor`'s call `asked`, made `now` (in milliseconds since 1970): what the server does with it.
pub fn claim(actors: &ActorHost, key: &str, actor: &str, asked: &str, now: u64) -> Result<Claim, String> {
    in_db(actors, actor, |tx| {
        tx.exec("delete from writes where key < ?", &[json!(format!("{:013}", now.saturating_sub(KEPT)))], false)?;
        let rows = tx.exec("select record from writes where key = ?", &[json!(key)], true)?;
        let found = rows.first().and_then(|r| r["record"].as_str()).and_then(|r| serde_json::from_str::<Value>(r).ok());
        Ok(match found {
            Some(record) => claimed(Some(&record), actor, asked),
            None => {
                let record = running(actor, asked).to_string();
                tx.exec("insert or replace into writes (key, record) values (?, ?)", &[json!(key), json!(record)], false)?;
                Claim::Run
            }
        })
    })
}

/// Keeps `record`, what a write answered, by its key.
pub fn keep(actors: &ActorHost, key: &str, actor: &str, record: &Value) -> Result<(), String> {
    in_db(actors, actor, |tx| {
        tx.exec("update writes set record = ? where key = ?", &[json!(record.to_string()), json!(key)], false)?;
        Ok(())
    })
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
            (super::tools::read_only(name), super::tools::no_store(name))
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
        if !self.actors.active() {
            let why = "This server isn't the network's active one now, so it runs no write. Ask again in a moment.";
            return not_run(14, "WRITE_NOT_RUN", why);
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        let claim = match {
            let (actors, key, actor, asked) = (self.actors.clone(), write.key.clone(), write.actor.clone(), write.asked.clone());
            tokio::task::spawn_blocking(move || claim(&actors, &key, &actor, &asked, now)).await.map_err(|e| e.to_string()).and_then(|c| c)
        } {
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
        if let Err(why) = {
            let (actors, key, actor, record) = (self.actors.clone(), write.key.clone(), write.actor.clone(), record.clone());
            tokio::task::spawn_blocking(move || keep(&actors, &key, &actor, &record)).await.map_err(|e| e.to_string()).and_then(|c| c)
        } {
            eprintln!("runtime: what a write answered wasn't kept, so asked again it says it's still running: {why}");
        }
        response
    }
}
