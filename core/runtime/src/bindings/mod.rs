//! The bindings a call or an actor is handed in `env`, as ops: each does its effect in the host, or, replaying, hands
//! back what it got the first time, in the order it came back; either way it's recorded with the task. A binding that
//! waits is aborted when its task is killed or cut off: its work is dropped (a request in flight is closed), and what
//! follows its `await` never runs.
pub mod container;
pub mod duckdb;
pub mod edge;
pub mod fetch;
pub mod program;
pub mod push;
pub mod runtime;
pub mod telemetry;

use crate::engine::{ActorKey, Asked, Got, Shared};
use crate::scheduler::{Action, Event, Task};
use deno_core::{OpState, op2};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

/// Whose an app's database is (a subject's, or the network's for `own: "network"`), its migrations, and the artifact
/// whose keys encrypt it (relative to its owner, e.g. `"own/app"` or `"made/vault/items"`), if encrypted.
#[derive(Clone, Debug, Default)]
pub struct DatabaseOf {
    pub network: bool,
    pub migrations: Vec<String>,
    pub encrypted: Option<String>,
}

impl DatabaseOf {
    /// From an app's manifest (`defineApp`). Its `encrypted` names its own artifact (`true`) or one it makes
    /// (`made/<app>/…`): the edge hands the keys of what's named for the app's calls, so another app's is refused.
    pub fn of(app: &Value) -> Result<Self, String> {
        let name = app["name"].as_str().unwrap_or_default();
        let encrypted = match &app["encrypted"] {
            Value::Null | Value::Bool(false) => None,
            Value::Bool(true) => Some(format!("own/{name}")),
            Value::String(rel)
                if rel.strip_prefix(&format!("made/{name}/")).is_some_and(|rest| {
                    !rest.is_empty() && rest.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
                }) =>
            {
                Some(rel.clone())
            }
            other => {
                return Err(format!(
                    "{name} is encrypted with {other}: an app is encrypted with its own artifact's keys (`true`) or one it makes (`made/{name}/…`)"
                ));
            }
        };
        Ok(Self {
            network: app["own"] == "network",
            migrations: app["migrations"]
                .as_array()
                .map(|m| m.iter().filter_map(|s| s.as_str().map(String::from)).collect())
                .unwrap_or_default(),
            encrypted,
        })
    }
}

/// A binding the server that runs the runtime gives, which the runtime alone can't: `env.APPS`, `env.BLOBS`,
/// `env.HOOKS`, `env.DEVICES`, `env.NETWORK.servers()`, `ctx.owns` and a Vault item's `env.FETCH`.
pub struct PlatformCall {
    /// The app whose code asks.
    pub app: String,
    pub subject: Option<String>,
    /// Who made the call, as JSON (`one.d.ts`'s `Caller`).
    pub caller: Option<String>,
    /// Which binding: `apps.call`, `blobs.get`, `fetch` and so on.
    pub what: String,
    pub args: Value,
    /// A request's or a blob's body, from the host.
    pub body: Option<bytes::Bytes>,
}

/// Its answer, and bytes kept in the host as a blob for the task (`blob` in the answer names it).
pub type PlatformAnswer = Result<(Value, Option<bytes::Bytes>), String>;

pub trait Platform: Send + Sync {
    fn call(&self, call: PlatformCall) -> futures::future::BoxFuture<'static, PlatformAnswer>;

    /// The codec for an encrypted database's `artifact`, fetched from the edge for this call.
    fn codec(
        &self,
        _app: &str,
        _subject: &str,
        _caller: Option<&str>,
        _artifact: &str,
    ) -> Result<crate::database::bucket::Codec, String> {
        Ok(crate::database::bucket::Codec::Plain)
    }
}

/// Aborts one binding's work.
#[derive(Default)]
pub struct Abort {
    done: Cell<bool>,
    notify: Notify,
}

impl Abort {
    pub fn abort(&self) {
        self.done.set(true);
        self.notify.notify_waiters();
    }

    async fn wait(&self) {
        while !self.done.get() {
            self.notify.notified().await;
        }
    }
}

/// What hands a task back what its bindings got, in place of the host doing them: a recorded call's log (`Replay`),
/// or the model checker (`src/bin/explore.rs`), which answers each as a step it chooses. The bindings it doesn't
/// `answer` the host does for real.
pub trait Answers {
    /// Whether it hands back what binding `name` got.
    fn answers(&self, name: &str) -> bool;
    /// A binding that waits: what it got, its task's `call`-th.
    fn wait(self: Rc<Self>, task: Task, call: u32, name: String, args: Value) -> futures::future::LocalBoxFuture<'static, Got>;
    /// A binding that answers at once.
    fn now(&self, task: Task, name: &str, args: &Value) -> Got;
}

/// What a task got, handed back in the order it came back.
pub struct Replay {
    asked: Vec<Asked>,
    next: Cell<u32>,
    sync: Cell<usize>,
    notify: Notify,
}

impl Replay {
    pub fn new(asked: Vec<Asked>) -> Self {
        Self { asked, next: Cell::new(0), sync: Cell::new(0), notify: Notify::new() }
    }
}

impl Answers for Replay {
    fn answers(&self, _name: &str) -> bool {
        true
    }

    fn wait(self: Rc<Self>, _task: Task, call: u32, name: String, args: Value) -> futures::future::LocalBoxFuture<'static, Got> {
        Box::pin(async move {
            let Some(asked) = self.asked.iter().find(|a| a.call == call) else {
                return Got::Failed(format!("replay: the task asked for {name} where it didn't"));
            };
            if asked.name != name || asked.args != args {
                return Got::Failed(format!(
                    "replay: the task asked for {name} {args} where it asked for {} {}",
                    asked.name, asked.args
                ));
            }
            while self.next.get() != asked.order {
                self.notify.notified().await;
            }
            self.next.set(asked.order + 1);
            self.notify.notify_waiters();
            asked.got.clone()
        })
    }

    /// The next binding the task asked for that answered at once.
    fn now(&self, _task: Task, name: &str, _args: &Value) -> Got {
        let i = self.sync.get();
        let found = self.asked.iter().filter(|a| a.order == u32::MAX).nth(i);
        self.sync.set(i + 1);
        match found {
            Some(a) if a.name == name => a.got.clone(),
            _ => Got::Failed(format!("replay: the task asked for {name} where it didn't")),
        }
    }
}

/// Tracks which actor is currently awaiting another actor across all threads of a node, so a cycle (`A -> B -> A`,
/// self-call `A -> A`, or concurrent `A <-> B`) fails fast with a clear error instead of hanging.
#[derive(Default)]
pub struct ActorWaits {
    edges: Mutex<HashMap<ActorKey, HashMap<ActorKey, usize>>>,
}

/// Removes one `from -> to` wait edge on first release or drop (whichever happens first: target replies or caller is
/// killed).
pub struct WaitGuard {
    waits: Arc<ActorWaits>,
    edge: Mutex<Option<(ActorKey, ActorKey)>>,
}

impl WaitGuard {
    pub fn release(&self) {
        if let Some((from, to)) = self.edge.lock().unwrap().take() {
            self.waits.remove(&from, &to);
        }
    }
}

impl Drop for WaitGuard {
    fn drop(&mut self) {
        self.release();
    }
}

fn actor_label(k: &ActorKey) -> String {
    format!("{}/{}/{}", k.app, k.class, k.name)
}

impl ActorWaits {
    /// Registers `from` awaiting `to`, or returns an error naming the cycle if `to` already waits on `from`.
    pub fn enter(self: &Arc<Self>, from: ActorKey, to: ActorKey) -> Result<Arc<WaitGuard>, String> {
        let mut edges = self.edges.lock().unwrap();
        if from == to {
            return Err(format!("actor cycle: {} -> {}", actor_label(&from), actor_label(&to)));
        }
        // BFS from `to` looking for `from`.
        let mut prev: HashMap<ActorKey, ActorKey> = HashMap::new();
        let mut seen: HashSet<ActorKey> = HashSet::from([to.clone()]);
        let mut q: VecDeque<ActorKey> = VecDeque::from([to.clone()]);
        while let Some(cur) = q.pop_front() {
            if let Some(nexts) = edges.get(&cur) {
                for next in nexts.keys() {
                    if *next == from {
                        let mut chain = vec![from.clone(), cur.clone()];
                        let mut back = &cur;
                        while let Some(p) = prev.get(back) {
                            chain.push(p.clone());
                            back = p;
                        }
                        chain.push(from.clone());
                        chain.reverse();
                        let path = chain.iter().map(actor_label).collect::<Vec<_>>().join(" -> ");
                        return Err(format!("actor cycle: {path}"));
                    }
                    if seen.insert(next.clone()) {
                        prev.insert(next.clone(), cur.clone());
                        q.push_back(next.clone());
                    }
                }
            }
        }
        *edges.entry(from.clone()).or_default().entry(to.clone()).or_default() += 1;
        Ok(Arc::new(WaitGuard { waits: self.clone(), edge: Mutex::new(Some((from, to))) }))
    }

    fn remove(&self, from: &ActorKey, to: &ActorKey) {
        let mut edges = self.edges.lock().unwrap();
        if let Some(nexts) = edges.get_mut(from) {
            if let Some(n) = nexts.get_mut(to) {
                *n -= 1;
                if *n == 0 {
                    nexts.remove(to);
                }
            }
            if nexts.is_empty() {
                edges.remove(from);
            }
        }
    }
}

/// A table every isolate on every thread reads at once, held by the host: what ETS and persistent_term are for, since
/// isolates share no JavaScript objects. Values are structured-clone bytes, so any plain data, bytes too. Kept for the
/// runtime's own shared state, not exposed to apps in `env`.
#[derive(Default)]
pub struct Table {
    rows: dashmap::DashMap<(String, String), Arc<[u8]>>,
}

impl Table {
    pub fn get(&self, table: &str, key: &str) -> Option<Arc<[u8]>> {
        self.rows.get(&(table.to_string(), key.to_string())).map(|r| r.clone())
    }

    pub fn put(&self, table: &str, key: &str, value: &[u8]) {
        self.rows.insert((table.to_string(), key.to_string()), value.into());
    }

    pub fn delete(&self, table: &str, key: &str) -> bool {
        self.rows.remove(&(table.to_string(), key.to_string())).is_some()
    }
}

/// Big bytes, kept in the host where a task reads them in parts and a binding streams them, so none lands in an
/// isolate's heap whole. Each belongs to the task that made it, and goes when its task is answered.
#[derive(Default)]
pub struct Blobs {
    next: Cell<u64>,
    blobs: RefCell<std::collections::HashMap<u64, (Task, bytes::Bytes)>>,
}

impl Blobs {
    pub fn put(&self, task: Task, bytes: bytes::Bytes) -> u64 {
        let id = self.next.get() + 1;
        self.next.set(id);
        self.blobs.borrow_mut().insert(id, (task, bytes));
        id
    }

    pub fn get(&self, id: u64) -> Option<bytes::Bytes> {
        self.blobs.borrow().get(&id).map(|(_, b)| b.clone())
    }

    pub fn drop_task(&self, task: Task) {
        self.blobs.borrow_mut().retain(|_, (t, _)| *t != task);
    }

    pub fn len(&self) -> usize {
        self.blobs.borrow().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

fn host(state: &OpState) -> Shared {
    state.borrow::<Shared>().clone()
}

fn killed() -> JsErrorBox {
    JsErrorBox::generic("killed")
}

/// Checks whether an untrusted app's declared `permissions` (`one.d.ts` `Permission`) cover a binding call.
/// Returns `Ok(())` when allowed or `Err(reason)` when refused. Trusted apps are unlimited and skip this check.
pub fn check_permission(permissions: &[String], name: &str, args: &Value) -> Result<(), String> {
    let has = |needed: &str| permissions.iter().any(|p| p == needed);
    match name {
        "sleep" | "images" => Ok(()),
        "fetch" => {
            if let Some(vault) = args["vault"].as_str() {
                let needed = format!("vault:{vault}");
                if has(&needed) { Ok(()) } else { Err(format!("{needed} isn't among this app's permissions")) }
            } else {
                let raw = args["url"].as_str().ok_or_else(|| "fetch needs a url".to_string())?;
                let parsed = url::Url::parse(raw).map_err(|e| format!("invalid fetch url: {e}"))?;
                let host = parsed.host_str().ok_or_else(|| "fetch url has no host".to_string())?;
                let needed = format!("fetch:{host}");
                if has(&needed) || has("fetch:*") {
                    Ok(())
                } else {
                    Err(format!("{needed} isn't among this app's permissions"))
                }
            }
        }
        "ai" => has("ai").then_some(()).ok_or_else(|| "ai isn't among this app's permissions".into()),
        "notify" => has("notify").then_some(()).ok_or_else(|| "notify isn't among this app's permissions".into()),
        "apps" => {
            let app = args["app"].as_str().ok_or_else(|| "apps.call needs an app".to_string())?;
            let tool = args["tool"].as_str();
            let broad = format!("app:{app}");
            let exact = tool.map(|t| format!("app:{app}:{t}"));
            if has(&broad) || exact.as_deref().is_some_and(has) {
                Ok(())
            } else {
                let needed = exact.unwrap_or(broad);
                Err(format!("{needed} isn't among this app's permissions"))
            }
        }
        "event" => {
            let ev = args["event"].as_str().ok_or_else(|| "event needs a name".to_string())?;
            let needed = format!("event:{ev}");
            if has(&needed) { Ok(()) } else { Err(format!("{needed} isn't among this app's permissions")) }
        }
        "hook" => {
            let hook = args["hook"].as_str().ok_or_else(|| "hook needs a name".to_string())?;
            let needed = format!("hook:{hook}");
            if has(&needed) { Ok(()) } else { Err(format!("{needed} isn't among this app's permissions")) }
        }
        "artifact" => {
            let mode = args["mode"].as_str().ok_or_else(|| "artifact needs a mode".to_string())?;
            let art = args["name"].as_str().ok_or_else(|| "artifact needs a name".to_string())?;
            let needed = format!("artifact:{mode}:{art}");
            if has(&needed) { Ok(()) } else { Err(format!("{needed} isn't among this app's permissions")) }
        }
        _ => Err(format!("{name} isn't among this app's permissions")),
    }
}

/// A request, its body from a blob in the host or a string; the response's body is kept in the host as a blob, and
/// the task reads it in parts. Dropping the future closes the request.
async fn fetch(
    client: reqwest::Client,
    _app: &str,
    args: &Value,
    body: Option<bytes::Bytes>,
) -> Result<(Value, bytes::Bytes), String> {
    let url = args["url"].as_str().ok_or("fetch needs a url")?;
    let method =
        reqwest::Method::from_bytes(args["method"].as_str().unwrap_or("GET").as_bytes()).map_err(|e| e.to_string())?;
    let mut req = client.request(method, url);
    for (k, v) in args["headers"].as_object().into_iter().flatten() {
        req = req.header(k, v.as_str().unwrap_or_default());
    }
    if let Some(body) = body {
        req = req.body(body);
    }
    // fetch answers with any status, as the Fetch standard does: a 401 is a Response, not an error.
    let res = req.send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let headers: serde_json::Map<String, Value> = res
        .headers()
        .iter()
        .map(|(k, v)| (k.to_string(), Value::String(v.to_str().unwrap_or_default().to_string())))
        .collect();
    let bytes = res.bytes().await.map_err(|e| e.to_string())?;
    Ok((json!({ "status": status, "headers": headers }), bytes))
}

/// Starts a binding's work for a task: its id, by which the engine hands its answer to the task's JavaScript, alone
/// in a turn of its own (`Engine::turn`). If the task ends first, the work is dropped (a request in flight is closed)
/// and its JavaScript never hears back. Handed back from the task's record when replaying.
pub(crate) fn ask(
    host: &Shared,
    task: Task,
    name: &str,
    args: Value,
    work: impl std::future::Future<Output = Got> + 'static,
) -> Result<f64, JsErrorBox> {
    let mut h = host.borrow_mut();
    let Some(Action::Wait { binding, .. }) = h.sched.step(Event::Asked { task }).pop() else { return Err(killed()) };
    let abort = Rc::new(Abort::default());
    h.aborts.insert(binding, abort.clone());
    let running = h.tasks.get_mut(&task).ok_or_else(killed)?;
    running.calls += 1;
    let (replay, call) = (running.replay.clone().filter(|r| r.answers(name)), running.calls - 1);
    h.asked.insert(binding, (task, call, name.to_string(), args.clone()));
    let name = name.to_string();
    h.inflight.push(Box::pin(async move {
        let got = match replay {
            Some(replay) => tokio::select! {
                got = replay.wait(task, call, name, args) => got,
                _ = abort.wait() => Got::Failed("aborted".into()),
            },
            None => tokio::select! {
                got = work => got,
                _ = abort.wait() => Got::Failed("aborted".into()),
            },
        };
        (binding, got)
    }));
    Ok(binding as f64)
}

/// A binding that waits: sleep and fetch. Its id; its answer comes by `resume`.
#[op2]
pub fn op_binding(
    state: &mut OpState,
    #[number] task: u64,
    #[string] name: String,
    #[serde] args: serde_json::Value,
) -> Result<f64, JsErrorBox> {
    let host = host(state);
    let (app_name, permissions, forward) = {
        let h = host.borrow();
        let running = h.tasks.get(&task).ok_or_else(killed)?;
        let perms = h.permissions.get(&running.app).and_then(|p| p.clone());
        (running.app_name.clone(), perms, h.forward.clone())
    };
    if let Some(perms) = &permissions {
        check_permission(perms, &name, &args).map_err(JsErrorBox::generic)?;
    }
    let (h, n, a) = (host.clone(), name.clone(), args.clone());
    let work = async move {
        let (host, name, args) = (h, n, a);
        // An untrusted app's process asks its host, with its bytes over the pipe.
        if let Some(forward) = forward.filter(|_| name != "sleep" && name != "images") {
            let mut args = args.clone();
            if let Some(b) = args["blob"].as_u64().and_then(|b| host.borrow().blobs.get(b)) {
                args["body"] = json!(crate::untrusted::hex(&b));
            }
            return match forward.call(app_name.clone(), name.clone(), args).await {
                Got::Value(mut v) if name == "fetch" => {
                    let body = crate::untrusted::unhex(v["body"].as_str().unwrap_or_default());
                    v["body"] = Value::Null;
                    v["blob"] = json!(host.borrow().blobs.put(task, body.into()));
                    Got::Value(v)
                }
                got => got,
            };
        }
        // A Vault item's fetch, and what only the server gives, go to the platform the server runs.
        if name == "platform" || (name == "fetch" && args.get("vault").is_some_and(Value::is_string)) {
            let (platform, call) = {
                let h = host.borrow();
                let running = h.tasks.get(&task);
                let body = args["blob"]
                    .as_u64()
                    .and_then(|b| h.blobs.get(b))
                    .or_else(|| args["body"].as_str().map(|s| bytes::Bytes::from(s.to_string())));
                let call = PlatformCall {
                    app: app_name.clone(),
                    subject: running.and_then(|r| r.log.subject.clone()),
                    caller: running.and_then(|r| r.caller.clone()),
                    what: if name == "fetch" {
                        "fetch".into()
                    } else {
                        args["what"].as_str().unwrap_or_default().into()
                    },
                    args: args.clone(),
                    body,
                };
                (h.platform.clone(), call)
            };
            let Some(platform) = platform else { return Got::Failed(format!("this runtime has no {}", call.what)) };
            return match platform.call(call).await {
                Ok((mut v, bytes)) => {
                    if let Some(b) = bytes {
                        v["blob"] = json!(host.borrow().blobs.put(task, b));
                    }
                    Got::Value(v)
                }
                Err(e) => Got::Failed(e),
            };
        }
        match name.as_str() {
            "sleep" => {
                tokio::time::sleep(std::time::Duration::from_millis(args.as_u64().unwrap_or(0))).await;
                Got::Value(Value::Null)
            }
            "fetch" => {
                let (client, body) = {
                    let h = host.borrow();
                    (
                        h.client.clone(),
                        args["blob"]
                            .as_u64()
                            .and_then(|b| h.blobs.get(b))
                            .or_else(|| args["body"].as_str().map(|s| bytes::Bytes::from(s.to_string()))),
                    )
                };
                match fetch(client, &app_name, &args, body).await {
                    Ok((mut head, bytes)) => {
                        head["blob"] = json!(host.borrow().blobs.put(task, bytes));
                        Got::Value(head)
                    }
                    Err(e) => Got::Failed(e),
                }
            }
            "images" => {
                let blobs = {
                    let h = host.borrow();
                    let mut map = std::collections::HashMap::new();
                    for id in ::images::referenced_blobs(&args) {
                        if let Some(b) = h.blobs.get(id) {
                            map.insert(id, b);
                        }
                    }
                    map
                };
                let run = tokio::task::spawn_blocking(move || ::images::run(&args, &blobs))
                    .await
                    .map_err(|e| format!("images task failed: {e}"))
                    .and_then(|answer| answer);
                match run {
                    Ok((mut head, Some(bytes))) => {
                        head["blob"] = json!(host.borrow().blobs.put(task, bytes));
                        Got::Value(head)
                    }
                    Ok((head, None)) => Got::Value(head),
                    Err(e) => Got::Failed(e),
                }
            }
            _ => Got::Failed(format!("no binding {name}")),
        }
    };
    ask(&host, task, &name, args, work)
}

/// The database a task's call is for, its transaction opened this turn if it isn't yet.
fn database(host: &Shared, task: Task) -> Result<(Arc<crate::actor::ActorHost>, crate::actor::ActorId), String> {
    let (actors, id, of, open, cached_codec, platform, app_name, caller) = {
        let h = host.borrow();
        let running = h.tasks.get(&task).ok_or("killed")?;
        let actors = h.actors.clone().ok_or("this runtime keeps no databases")?;
        let of = h.databases.get(&running.app_name).cloned().unwrap_or_default();
        let key = match (&running.actor, of.network) {
            (Some(actor), _) => actor.name.clone(),
            (None, true) => "network".to_string(),
            (None, false) => running.log.subject.clone().unwrap_or_else(|| "network".into()),
        };
        let id = crate::actor::ActorId::new(running.app_name.clone(), key);
        let open = h.open.as_ref().is_some_and(|(t, open)| *t == task && *open == id);
        let cached_codec = running.codecs.get(&id).cloned();
        (actors, id, of, open, cached_codec, h.platform.clone(), running.app_name.clone(), running.caller.clone())
    };
    if !open {
        // Another task's turn that opened a database ended before this one ran: what it wrote commits first, so a thread
        // holds one transaction at a time, which another thread's turn may wait on (`ActorHost::begin`) but which never
        // waits on one itself.
        crate::engine::commit_open(host);
        let codec = match (&of.encrypted, cached_codec) {
            (None, _) => crate::database::bucket::Codec::Plain,
            (Some(_), Some(codec)) => codec,
            (Some(rel), None) => {
                let platform = platform.ok_or("this runtime has no encryption platform")?;
                let artifact = format!("{}/{rel}", id.key.trim_end_matches('/'));
                let codec = platform.codec(&app_name, &id.key, caller.as_deref(), &artifact)?;
                if let Some(running) = host.borrow_mut().tasks.get_mut(&task) {
                    running.codecs.insert(id.clone(), codec.clone());
                }
                codec
            }
        };
        let schema: Vec<&str> = of.migrations.iter().map(String::as_str).collect();
        actors.begin(&id, &codec, &schema).map_err(|e| e.to_string())?;
        host.borrow_mut().open = Some((task, id.clone()));
    }
    Ok((actors, id))
}

/// `ctx.storage.sql.exec(query, ...bindings)` in the call's database: its rows, and how many it wrote. What a turn
/// writes commits as it ends (`Engine::end_turn`).
#[op2]
#[serde]
pub fn op_sql(
    state: &mut OpState,
    #[number] task: u64,
    #[string] sql: String,
    #[serde] params: Vec<Value>,
    reading: bool,
) -> Result<serde_json::Value, JsErrorBox> {
    let args = json!({ "sql": sql, "params": params });
    let got = answered(state, task, "sql", args, |host| match database(host, task) {
        Err(e) => Got::Failed(e),
        Ok((actors, id)) => match actors.exec(&id, &sql, &params, reading) {
            Ok((rows, written)) => Got::Value(json!({ "rows": rows, "written": written })),
            Err(e) => Got::Failed(format!("{e:#}")),
        },
    })?;
    match got {
        Got::Value(v) => Ok(v),
        Got::Failed(e) => Err(JsErrorBox::generic(e)),
        _ => Err(JsErrorBox::generic("replay: the task asked for sql where it didn't")),
    }
}

/// `ctx.storage.getAlarm()` (`op` 0), `setAlarm(at)` (1) or `deleteAlarm()` (2) in the call's database.
#[op2]
#[serde]
pub fn op_alarm(state: &mut OpState, #[number] task: u64, op: u32, at: f64) -> Result<serde_json::Value, JsErrorBox> {
    let set = match op {
        1 => Some(Some(at as i64)),
        2 => Some(None),
        _ => None,
    };
    let got = answered(state, task, "alarm", json!({ "op": op, "at": at }), |host| match database(host, task) {
        Err(e) => Got::Failed(e),
        Ok((actors, id)) => match actors.alarm_op(&id, set) {
            Ok(at) => Got::Value(json!(at)),
            Err(e) => Got::Failed(format!("{e:#}")),
        },
    })?;
    match got {
        Got::Value(v) => Ok(v),
        Got::Failed(e) => Err(JsErrorBox::generic(e)),
        _ => Err(JsErrorBox::generic("replay: the task asked for its alarm where it didn't")),
    }
}

/// A method of an actor, wherever it is: the binding's id; its answer comes as structured-clone bytes.
#[op2]
pub fn op_actor(
    state: &mut OpState,
    #[number] task: u64,
    #[serde] to: crate::engine::ActorKey,
    #[string] method: String,
    #[buffer(copy)] args: Vec<u8>,
) -> Result<f64, JsErrorBox> {
    let host = host(state);
    let (forward, from_actor, replaying, actor_waits, subject, caller) = {
        let h = host.borrow();
        let running = h.tasks.get(&task).ok_or_else(killed)?;
        let (subject, caller) = (running.log.subject.clone(), running.caller.clone());
        (
            h.forward.is_some(),
            running.actor.clone(),
            running.replay.as_ref().is_some_and(|r| r.answers("actor")),
            h.actor_waits.clone(),
            subject,
            caller,
        )
    };
    if forward {
        return Err(JsErrorBox::generic("an untrusted app reaches no actor"));
    }
    let record = json!({ "actor": [to.app, to.class, to.name], "method": method });
    if replaying {
        return ask(&host, task, "actor", record, async { Got::Failed("replay".into()) });
    }
    let guard = match from_actor {
        Some(from) => match actor_waits.enter(from, to.clone()) {
            Ok(g) => Some(g),
            Err(cycle) => return ask(&host, task, "actor", record, async move { Got::Failed(cycle) }),
        },
        None => None,
    };
    let (answer, wait) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let work_guard = guard.clone();
    let work = async move {
        struct DropGuard(Option<Arc<WaitGuard>>);
        impl Drop for DropGuard {
            fn drop(&mut self) {
                if let Some(g) = self.0.take() {
                    g.release();
                }
            }
        }
        let _dg = DropGuard(work_guard);
        wait.await
            .map(|r| r.map(Got::Bytes).unwrap_or_else(Got::Failed))
            .unwrap_or_else(|_| Got::Failed("the actor's thread stopped".into()))
    };
    let id = ask(&host, task, "actor", record, work)?;
    host.borrow_mut().outgoing.push(crate::engine::Outgoing { to, method, args, subject, caller, answer, guard });
    Ok(id)
}

/// Records a binding that answered at once (its `order` is `u32::MAX`), or hands back what it got when replaying.
fn answered(
    state: &OpState,
    task: Task,
    name: &str,
    args: Value,
    now: impl FnOnce(&Shared) -> Got,
) -> Result<Got, JsErrorBox> {
    let host = host(state);
    let replay = host.borrow().tasks.get(&task).ok_or_else(killed)?.replay.clone().filter(|r| r.answers(name));
    let got = match replay {
        Some(r) => r.now(task, name, &args),
        None => {
            let _paused = state.try_borrow::<crate::watchdog::Host>().and_then(|h| h.pause());
            now(&host)
        }
    };
    let mut h = host.borrow_mut();
    let running = h.tasks.get_mut(&task).ok_or_else(killed)?;
    running.calls += 1;
    let call = running.calls - 1;
    running.log.asked.push(Asked { call, order: u32::MAX, name: name.to_string(), args, got: got.clone() });
    Ok(got)
}

/// Part of a blob held in the host: `len` bytes from `at`, fewer at its end.
#[op2]
#[buffer]
pub fn op_blob_read(
    state: &mut OpState,
    #[number] blob: u64,
    #[number] at: usize,
    #[number] len: usize,
) -> Result<Vec<u8>, JsErrorBox> {
    let b = host(state)
        .borrow()
        .blobs
        .get(blob)
        .ok_or_else(|| JsErrorBox::generic("no such blob: it went with its task"))?;
    let at = at.min(b.len());
    Ok(b[at..(at + len).min(b.len())].to_vec())
}

/// A blob's size, or a new blob made from bytes a task wrote.
#[op2(fast)]
#[number]
pub fn op_blob_size(state: &mut OpState, #[number] blob: u64) -> Result<u64, JsErrorBox> {
    host(state).borrow().blobs.get(blob).map(|b| b.len() as u64).ok_or_else(|| JsErrorBox::generic("no such blob"))
}

/// Joins parts a task wrote into one blob in the host; the parts' memory is the isolate's until they're collected.
#[op2]
#[number]
pub fn op_blob_make(state: &mut OpState, #[number] task: u64, #[serde] parts: Vec<deno_core::JsBuffer>) -> u64 {
    let mut out = bytes::BytesMut::new();
    for p in &parts {
        out.extend_from_slice(p);
    }
    host(state).borrow().blobs.put(task, out.freeze())
}

/// Nanoseconds since the Unix epoch.
#[op2(fast)]
#[bigint]
pub fn op_time(state: &mut OpState, #[number] task: u64) -> Result<u64, JsErrorBox> {
    let got = answered(state, task, "time", Value::Null, |_| {
        Got::Time(
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos() as u64
        )
    })?;
    match got {
        Got::Time(t) => Ok(t),
        _ => Err(JsErrorBox::generic("replay: the task asked for the time where it didn't")),
    }
}

#[op2(fast)]
pub fn op_random(state: &mut OpState, #[number] task: u64) -> Result<f64, JsErrorBox> {
    let got = answered(state, task, "random", Value::Null, |_| {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).expect("the OS has randomness");
        Got::Number((u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64)
    })?;
    match got {
        Got::Number(n) => Ok(n),
        _ => Err(JsErrorBox::generic("replay: the task asked for a random number where it didn't")),
    }
}

#[op2(fast)]
pub fn op_random_bytes(state: &mut OpState, #[number] task: u64, #[buffer] out: &mut [u8]) -> Result<(), JsErrorBox> {
    let len = out.len();
    let got = answered(state, task, "randomBytes", json!(len), |_| {
        let mut b = vec![0u8; len];
        getrandom::fill(&mut b).expect("the OS has randomness");
        Got::Bytes(b)
    })?;
    match got {
        Got::Bytes(b) if b.len() == len => {
            out.copy_from_slice(&b);
            Ok(())
        }
        _ => Err(JsErrorBox::generic("replay: the task asked for random bytes where it didn't")),
    }
}

/// `env.ENVIRONMENT.get(name)`: what this server's environment gives for `name`, which the app's manifest lists (as
/// its JavaScript checks first).
#[op2]
#[string]
pub fn op_environment(state: &mut OpState, #[number] task: u64, #[string] name: String) -> Result<String, JsErrorBox> {
    let got = answered(state, task, "environment", json!(name), |_| match std::env::var(&name) {
        Ok(v) => Got::Value(json!(v)),
        Err(_) => Got::Failed(format!("This server's environment has no {name}")),
    })?;
    match got {
        Got::Value(Value::String(v)) => Ok(v),
        Got::Failed(why) => Err(JsErrorBox::generic(why)),
        _ => Err(JsErrorBox::generic("replay: the task asked for the environment where it didn't")),
    }
}

/// A task's promise settled: what it returned as structured-clone bytes, or why it threw.
#[op2(fast)]
pub fn op_settled(state: &mut OpState, #[number] task: u64, ok: bool, #[buffer] value: &[u8]) {
    let answer = if ok { Ok(value.to_vec()) } else { Err(String::from_utf8_lossy(value).into_owned()) };
    host(state).borrow_mut().settled.push((task, answer));
}

/// A call's answer, before its task ends: the task goes on with the work it handed `ctx.waitUntil`, as a Worker's
/// invocation does after it responds.
#[op2(fast)]
pub fn op_replied(state: &mut OpState, #[number] task: u64, ok: bool, #[buffer] value: &[u8]) {
    let answer = if ok { Ok(value.to_vec()) } else { Err(String::from_utf8_lossy(value).into_owned()) };
    host(state).borrow_mut().replied.push((task, answer));
}
