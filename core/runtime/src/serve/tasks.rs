//! MCP's Tasks, as its extension `io.modelcontextprotocol/tasks` has them from MCP's 2026-07-28 (`OneCore.Tasks`): a
//! tool call a client starts, carries on from, checks back on with `tasks/get`, answers with `tasks/update` and
//! cancels with `tasks/cancel`.
//!
//! An app makes a tool a task with `taskSupport: "optional" | "required"`; One Core's own are `execute`, `deploy`,
//! `apps_update` and `update`. A client that says it takes tasks (in `_meta`, `io.modelcontextprotocol/clientCapabilities`)
//! is answered a task for a call of one of those; one that doesn't is answered as always, and a call of one that's
//! `required` is refused (-32021). A call is never a task for a sharing link's holder, or for whoever isn't a person.
//!
//! A task is its call, running here in a tokio task of its own, so it carries on whatever its caller does. What it
//! is is kept in the bucket at `<whoever it runs for>/tasks/<id>`, which is its `taskId` too, when it's made and
//! once it ends, for an hour after; until then this server answers for it from what it holds. One whose server has
//! stopped, or whose run ended without returning, has failed. Only whoever started a task sees it: to anyone else
//! it isn't there. Once a record is final it never changes (`end`), so whichever of its end, a cancel and a server
//! stopping comes first is the task's.
use super::{Principal, Server, is_link};
use crate::database::bucket::BucketStore;
use crate::mcp;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::task::AbortHandle;

pub const EXTENSION: &str = "io.modelcontextprotocol/tasks";
const CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";

/// How long a task is kept once it ends, and how often a client is asked to check on one at most and at least, in
/// milliseconds: a quarter of its age between them, so a task that ends in a moment is seen to have ended in one.
pub const KEPT: i64 = 3_600_000;
const POLL: i64 = 1_000;
const POLL_FIRST: i64 = 100;

/// The tools of One Core's own that run as a task (`task_support` in `definitions.ex`).
pub const OWN: [&str; 4] = ["execute", "deploy", "apps_update", "update"];

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

fn at(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn millis(at: &Value) -> i64 {
    at.as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map_or(0, |d| d.timestamp_millis())
}

/// A task this server is running: who started it, its tool, when, and how to stop it.
struct Running {
    actor: String,
    tool: String,
    created: i64,
    abort: AbortHandle,
}

/// The tasks this server runs, by id, and when it last swept each person's, which it does at most once in `SWEEP`.
#[derive(Default)]
pub struct Tasks(Mutex<HashMap<String, Running>>, Mutex<HashMap<String, std::time::Instant>>);

/// How long a person's tasks go unswept: each sweep lists their tasks in the bucket, and what it removes ended an hour ago.
const SWEEP: std::time::Duration = std::time::Duration::from_secs(3600);

/// The error a request is refused with when its client doesn't say it takes tasks and it needs one.
pub fn required(id: &Value) -> Value {
    let why = "Missing required client capability";
    let mut data = mcp::status(2, why, None);
    data["requiredCapabilities"] = json!({ "extensions": { EXTENSION: {} } });
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32021, "message": why, "data": data } })
}

/// Whether the request `params` say its client takes tasks.
pub fn capable(params: &Value) -> bool {
    params["_meta"][CAPABILITIES]["extensions"].get(EXTENSION).is_some()
}

/// Whether a record is over, however it ended.
pub fn is_final(record: &Value) -> bool {
    matches!(record["status"].as_str(), Some("completed" | "failed" | "cancelled"))
}

/// Ends a record as `changes` say, unless it already ended: its first end is its end, so a run that finishes after
/// a cancel, or a server found to have stopped after its run answered, changes nothing. Whether it was changed.
pub fn end(record: &mut Value, changes: Value, now: i64) -> bool {
    if is_final(record) {
        return false;
    }
    let created = millis(&record["createdAt"]);
    for (key, value) in changes.as_object().into_iter().flatten() {
        record[key] = value.clone();
    }
    record["lastUpdatedAt"] = json!(at(now));
    record["ttlMs"] = json!(now - created + KEPT);
    true
}

/// Whether a record that ended has outlived its hour.
pub fn expired(record: &Value, now: i64) -> bool {
    record["ttlMs"].as_i64().is_some_and(|ttl| millis(&record["createdAt"]) + ttl < now)
}

/// What a task's caller is shown of its record: MCP's task, without who started it, where it runs and its tool.
pub fn shown(record: &Value) -> Value {
    let mut shown = record.clone();
    for key in ["actor", "server", "tool"] {
        shown.as_object_mut().map(|o| o.remove(key));
    }
    shown
}

fn complete(mut result: Value) -> Value {
    result["resultType"] = json!("complete");
    result
}

fn failed(code: i64, why: &str, data: Option<Value>) -> Value {
    let error = json!({ "code": code, "message": why, "data": data.unwrap_or_else(|| mcp::status(2, why, None)) });
    json!({ "status": "failed", "statusMessage": why, "error": error })
}

fn lost() -> Value {
    let why = "Its server stopped while it ran this, so it may or may not have been done";
    failed(-32603, why, Some(mcp::status(14, why, Some("SERVER_STOPPED"))))
}

/// What a task's id names: whoever it runs for, and its record's name among theirs.
fn named(id: &str) -> Option<(&str, &str)> {
    let (subject, name) = id.split_once("/tasks/")?;
    let owner = subject == "network"
        || subject.strip_prefix("users/").is_some_and(|u| !u.is_empty() && !u.contains('/'))
        || subject.strip_prefix("groups/").is_some_and(|g| !g.is_empty() && !g.contains('/'));
    let shape = name.split_once('-').is_some_and(|(n, r)| {
        !n.is_empty()
            && n.bytes().all(|b| b.is_ascii_digit())
            && !r.is_empty()
            && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    });
    (owner && shape).then_some((subject, name))
}

fn not_found(id: &Value) -> Value {
    mcp::error(id, -32602, "Failed to retrieve task: Task not found")
}

impl Server {
    /// The tool `name`'s task support, `optional` or `required`, or none.
    pub(super) fn task_support(&self, name: &str) -> Option<String> {
        // One Core's own that run as a task, once this server has them (`tools.json`).
        if OWN.contains(&name) {
            return super::tools::has(name).then(|| "optional".into());
        }
        let (app, tool) = self.of(name)?;
        app.tool(&tool)?["taskSupport"].as_str().map(String::from)
    }

    fn task_key(&self, subject: &str, name: &str) -> String {
        format!("{}{subject}/tasks/{name}", self.config.prefix)
    }

    async fn task_read(&self, subject: &str, name: &str) -> Result<Option<Value>, String> {
        let (bucket, key) = (self.config.bucket.clone(), self.task_key(subject, name));
        let read = tokio::task::spawn_blocking(move || bucket.read(&key)).await.map_err(|e| e.to_string())?;
        Ok(read.map_err(|e| e.to_string())?.and_then(|(bytes, _)| serde_json::from_slice(&bytes).ok()))
    }

    /// Ends the task kept as `name` for `subject` as `changes` say, unless it ended: the record as it is.
    async fn task_end(&self, subject: &str, name: &str, changes: Value) -> Result<Value, String> {
        let (bucket, key) = (self.config.bucket.clone(), self.task_key(subject, name));
        let kept = tokio::task::spawn_blocking(move || {
            bucket.update(&key, &|was| {
                let mut record: Value = was.and_then(|b| serde_json::from_slice(b).ok()).unwrap_or(Value::Null);
                end(&mut record, changes.clone(), now());
                serde_json::to_vec(&record).unwrap_or_default()
            })
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
        serde_json::from_slice(&kept).map_err(|e| e.to_string())
    }

    /// Runs the call `params` as a task for `who`: accepted once its record is kept, which is what's answered, and
    /// the call goes on in a task of its own, its result kept once it ends.
    pub(super) async fn task_start(
        self: &std::sync::Arc<Self>,
        params: &Value,
        who: &Principal,
    ) -> Result<Value, String> {
        let (Some(actor), Some(subject)) = (who.actor.clone(), who.subject.clone()) else {
            return Err("A task is for a person".into());
        };
        let created = now();
        let mut random = [0u8; 18];
        getrandom::fill(&mut random).map_err(|e| e.to_string())?;
        use base64::Engine as _;
        let name = format!("{created}-{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random));
        let id = format!("{subject}/tasks/{name}");
        let tool = params["name"].as_str().unwrap_or_default().to_string();
        let record = json!({
            "taskId": id, "status": "working", "createdAt": at(created), "lastUpdatedAt": at(created),
            "ttlMs": null, "pollIntervalMs": POLL_FIRST, "actor": actor, "server": self.config.key, "tool": tool,
        });
        let (bucket, key, body) = (self.config.bucket.clone(), self.task_key(&subject, &name), record.to_string());
        tokio::task::spawn_blocking(move || bucket.write(&key, body.as_bytes()))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        let due = {
            let mut swept = self.held.tasks.1.lock().unwrap();
            let due = swept.get(&subject).is_none_or(|at| at.elapsed() >= SWEEP);
            if due {
                swept.insert(subject.clone(), std::time::Instant::now());
            }
            due
        };
        if due {
            let (me, swept) = (self.clone(), subject.clone());
            self.rt.spawn(async move {
                if let Err(why) = me.task_sweep(&swept).await {
                    eprintln!("runtime: {swept}'s tasks weren't swept: {why}");
                }
            });
        }
        let (me, call, owner, run) = (self.clone(), params.clone(), who.clone(), (subject.clone(), name.clone()));
        let runner = self.rt.spawn(async move { me.tools_call(&call, &owner).await });
        self.held
            .tasks
            .0
            .lock()
            .unwrap()
            .insert(id.clone(), Running { actor, tool, created, abort: runner.abort_handle() });
        // What it answers, or how it ended without, is kept as it ends.
        let me = self.clone();
        self.rt.spawn(async move {
            let changes = match runner.await {
                Ok(result) => json!({ "status": "completed", "result": result }),
                Err(e) if e.is_cancelled() => json!({ "status": "cancelled", "statusMessage": "It was cancelled." }),
                Err(e) => failed(-32603, &format!("It ended without an answer: {e}"), None),
            };
            if let Err(why) = me.task_end(&run.0, &run.1, changes).await {
                eprintln!("runtime: a task's end wasn't kept: {why}");
            }
            me.held.tasks.0.lock().unwrap().remove(&format!("{}/tasks/{}", run.0, run.1));
        });
        let mut task = shown(&record);
        task["resultType"] = json!("task");
        Ok(task)
    }

    /// Removes what's kept of `subject`'s tasks that ended over an hour ago, and has those whose server stopped fail, as
    /// each task made does (`OneCore.Tasks.swept/1`): so none is kept for long, however few are asked about again.
    async fn task_sweep(&self, subject: &str) -> Result<(), String> {
        let old = now() - KEPT;
        let (bucket, prefix) = (self.config.bucket.clone(), self.task_key(subject, ""));
        let at = prefix.clone();
        let keys = tokio::task::spawn_blocking(move || bucket.list(&at)).await.map_err(|e| e.to_string())?;
        for key in keys.map_err(|e| e.to_string())? {
            let name = &key[prefix.len()..];
            if !name.split_once('-').and_then(|(c, _)| c.parse::<i64>().ok()).is_some_and(|c| c < old) {
                continue;
            }
            let Some(record) = self.task_read(subject, name).await? else { continue };
            if expired(&record, now()) {
                let bucket = self.config.bucket.clone();
                tokio::task::spawn_blocking(move || bucket.remove(&key))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| e.to_string())?;
            } else if !is_final(&record) {
                let server = record["server"].as_str().unwrap_or_default();
                let stopped = if server == self.config.key {
                    !self.held.tasks.0.lock().unwrap().contains_key(&format!("{subject}/tasks/{name}"))
                } else {
                    !self.answers(server).await
                };
                if stopped {
                    self.task_end(subject, name, lost()).await?;
                }
            }
        }
        Ok(())
    }

    /// Answers `tasks/get`, `tasks/update` or `tasks/cancel` for whoever asked.
    pub(super) async fn task_handle(&self, rpc: &Value, method: &str, params: &Value, who: &Principal) -> Value {
        let Some(task) = params["taskId"].as_str() else {
            return mcp::error(rpc, -32602, "A task is asked for by its taskId");
        };
        let Some((subject, name)) = named(task) else { return not_found(rpc) };
        let Some(actor) = who.actor.as_deref().filter(|a| !is_link(a)) else { return not_found(rpc) };
        match self.task_answer(method, task, subject, name, actor).await {
            Ok(result) => mcp::reply(rpc, result),
            Err(None) => not_found(rpc),
            Err(Some(why)) => mcp::error(rpc, -32602, &why),
        }
    }

    /// `Err(None)`: it isn't there. `Err(Some(why))`: it's gone, as an hour has passed.
    async fn task_answer(
        &self,
        method: &str,
        id: &str,
        subject: &str,
        name: &str,
        actor: &str,
    ) -> Result<Value, Option<String>> {
        let internal = |why: String| Some(why);
        // A task this server runs for `actor` is answered as it's held, not from the bucket, which a client polling it
        // would be reading every second.
        let held = {
            let running = self.held.tasks.0.lock().unwrap();
            running.get(id).map(|r| (r.actor == actor, r.tool.clone(), r.created))
        };
        let running_here = held.is_some();
        let record = match held {
            Some((true, tool, created)) => json!({
                "taskId": id, "status": "working", "createdAt": at(created), "lastUpdatedAt": at(created),
                "ttlMs": null, "pollIntervalMs": POLL_FIRST, "actor": actor, "server": self.config.key, "tool": tool,
            }),
            Some((false, ..)) => return Err(None),
            None => {
                let Some(record) = self.task_read(subject, name).await.map_err(internal)? else { return Err(None) };
                if record["actor"].as_str() != Some(actor) {
                    return Err(None);
                }
                if expired(&record, now()) {
                    let (bucket, key) = (self.config.bucket.clone(), self.task_key(subject, name));
                    let _ = tokio::task::spawn_blocking(move || bucket.remove(&key)).await;
                    return Err(Some("Failed to retrieve task: Task has expired".into()));
                }
                record
            }
        };
        if is_final(&record) {
            return Ok(over(method, &record));
        }
        if record["server"].as_str() == Some(self.config.key.as_str()) {
            return self.task_running(method, id, subject, name, record, running_here).await.map_err(internal);
        }
        // Another server runs it, which this one doesn't reach to ask: it's as it was kept, unless that server no
        // longer answers, which has lost it.
        let server = record["server"].as_str().unwrap_or_default().to_string();
        if self.answers(&server).await {
            if method == "cancel" {
                let kept = self
                    .task_end(subject, name, json!({ "status": "cancelled", "statusMessage": "It was cancelled." }))
                    .await
                    .map_err(internal)?;
                return Ok(over(method, &kept));
            }
            return Ok(over(method, &record));
        }
        let kept = self.task_end(subject, name, lost()).await.map_err(internal)?;
        Ok(over(method, &kept))
    }

    async fn task_running(
        &self,
        method: &str,
        id: &str,
        subject: &str,
        name: &str,
        record: Value,
        here: bool,
    ) -> Result<Value, String> {
        if !here {
            // Its record says it runs here and nothing does: this server stopped, or started again.
            let kept = self.task_end(subject, name, lost()).await?;
            return Ok(over(method, &kept));
        }
        match method {
            "get" => {
                let created = millis(&record["createdAt"]);
                let polled = ((now() - created) / 4).clamp(POLL_FIRST, POLL);
                let mut shown = shown(&record);
                shown["pollIntervalMs"] = json!(polled);
                Ok(complete(shown))
            }
            "update" => Ok(complete(json!({}))),
            _ => {
                let running = self.held.tasks.0.lock().unwrap().remove(id);
                self.task_end(subject, name, json!({ "status": "cancelled", "statusMessage": "It was cancelled." }))
                    .await?;
                if let Some(running) = running {
                    running.abort.abort();
                }
                Ok(complete(json!({})))
            }
        }
    }
}

/// What a task whose call is over answers: `get` its record, anything else nothing.
fn over(method: &str, record: &Value) -> Value {
    complete(if method == "get" { shown(record) } else { json!({}) })
}
