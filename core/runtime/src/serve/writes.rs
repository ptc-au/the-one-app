//! A write asked more than once is done once, by its idempotency key, as Stripe's API and the IETF's
//! `Idempotency-Key` header have one. A client says a key in the `_meta` of a `tools/call` (`idempotencyKey`), and the
//! same key each time it asks that call again, of this server or another: a page asks again after an error, and a
//! device asks another server too where the first hasn't answered within 3 s (`HEDGE` in `core/client/src/rpc.rs`).
//!
//! The server that runs it claims the key first, in the network's bucket, `<subject>/writes/<key>`, with a write made
//! only where there's nothing (If-None-Match), just before it runs, so a call that never began holds nothing. Once it's
//! answered, it keeps what it answered there for a day. Another server, or this one, asked it again answers what was
//! kept, or, while it runs, `ABORTED` (`WRITE_NOT_RUN`), which a page asks again after and a device's hedge waits on
//! the first for. A server that crashed as it ran one holds its claim: the write may have been done, so it isn't
//! done again, as Stripe's isn't.
//!
//! What a tool that says `noStore` answers (an encrypted item) is kept only encrypted to the device that asked
//! (`client::sealed`), which its client opens (`opened` in `core/client/src/rpc.rs`); one from a browser keeps only
//! that it's done, which it's answered as an error, and its page reads again what it did.
//!
//! A key is `<milliseconds since 1970 when it was made>-<random>`, so what's past its day goes by its name alone.
use super::{Principal, Server};
use crate::database::bucket::{BucketStore, List, WriteStatus};
use serde_json::{Value, json};
use std::sync::Arc;

/// How long what a write answered is kept, in milliseconds.
pub const KEPT: u64 = 24 * 60 * 60 * 1000;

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
    path: String,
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
            path: format!("{}/writes/{key}", who.subject.as_deref().unwrap_or("network")),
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
        let bucket = self.config.bucket.clone();
        let (path, record) = (write.path.clone(), running(&write.actor, &write.asked).to_string());
        // `None` where the claim was made; else what's there, `None` where it isn't JSON or went, as one being made.
        let found = tokio::task::spawn_blocking(move || match bucket.write_if_absent(&path, record.as_bytes())? {
            WriteStatus::Ok => Ok(None),
            WriteStatus::Exists => {
                Ok(Some(bucket.read(&path)?.and_then(|(data, _)| serde_json::from_slice::<Value>(&data).ok())))
            }
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|found| found);
        let claim = match found {
            Ok(None) => Claim::Run,
            Ok(Some(record)) => claimed(Some(&record.unwrap_or_else(|| json!({ "actor": write.actor, "asked": write.asked }))), &write.actor, &write.asked),
            Err(why) => {
                let why = format!("This wasn't done, as its idempotency key couldn't be kept: {why:#}");
                return not_run(14, "WRITE_NOT_RUN", &why);
            }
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
        self.sweep(&write);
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
        let record = done(&write.actor, &write.asked, (!write.secret).then_some(answered), sealed).to_string();
        // Kept after it's answered, which nothing waits on: asked again meanwhile, it's still running.
        let bucket = self.config.bucket.clone();
        self.rt.spawn_blocking(move || {
            if let Err(why) = bucket.write(&write.path, record.as_bytes()) {
                eprintln!("runtime: what a write answered wasn't kept, so asked again it says it's still running: {why:#}");
            }
        });
        response
    }

    /// Removes the keys under `write`'s subject that are past their day, at most once an hour on each server, in the
    /// background: listed in order, oldest first.
    fn sweep(&self, write: &Write) {
        let prefix = write.path[..write.path.len() - write.key.len()].to_string();
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
        {
            let mut swept = self.swept.lock().unwrap();
            if swept.get(&prefix).is_some_and(|at| now.saturating_sub(*at) < 60 * 60 * 1000) {
                return;
            }
            swept.insert(prefix.clone(), now);
        }
        let bucket = self.config.bucket.clone();
        self.rt.spawn_blocking(move || {
            let list = List { prefix: prefix.clone(), limit: Some(1000), ..List::default() };
            let Ok(page) = bucket.page(&list) else { return };
            for object in page.objects {
                let key = &object.key[object.key.len().min(prefix.len())..];
                if made(key).is_none_or(|made| made + KEPT > now) {
                    break;
                }
                let _ = bucket.remove(&object.key);
            }
        });
    }
}
