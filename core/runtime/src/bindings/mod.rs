//! The bindings a call or an actor is handed in `env`, as ops: each does its effect in the host, or, replaying, hands
//! back what it got the first time, in the order it came back; either way it's recorded with the task. A binding that
//! waits is aborted when its task is killed or cut off: its work is dropped (a request in flight is closed), and what
//! follows its `await` never runs.
pub mod fetch;

use crate::engine::{Asked, Got, Shared};
use crate::scheduler::{Action, Event, Task};
use deno_core::{OpState, op2, v8};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use tokio::sync::Notify;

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

    async fn take(&self, call: u32, name: &str, args: &Value) -> Got {
        let Some(asked) = self.asked.iter().find(|a| a.call == call) else {
            return Got::Failed(format!("replay: the task asked for {name} where it didn't"));
        };
        if asked.name != name || &asked.args != args {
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
    }

    /// The next binding the task asked for that answered at once.
    fn take_sync(&self, name: &str) -> Got {
        let i = self.sync.get();
        let found = self.asked.iter().filter(|a| a.order == u32::MAX).nth(i);
        self.sync.set(i + 1);
        match found {
            Some(a) if a.name == name => a.got.clone(),
            _ => Got::Failed(format!("replay: the task asked for {name} where it didn't")),
        }
    }
}

/// A table every isolate on every thread reads at once, held by the host: what ETS and persistent_term are for, since
/// isolates share no JavaScript objects. Values are structured-clone bytes, so any plain data, bytes too.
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

/// A request, its body from a blob in the host or a string; the response's body is kept in the host as a blob, and
/// the task reads it in parts. Dropping the future closes the request.
async fn fetch(
    client: reqwest::Client,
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
    let (replay, call) = (running.replay.clone(), running.calls - 1);
    h.asked.insert(binding, (task, call, name.to_string(), args.clone()));
    let name = name.to_string();
    h.inflight.push(Box::pin(async move {
        let got = match &replay {
            Some(replay) => replay.take(call, &name, &args).await,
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
    #[smi] task: u32,
    #[string] name: String,
    #[serde] args: serde_json::Value,
) -> Result<f64, JsErrorBox> {
    let host = host(state);
    let task = task as Task;
    let forward = host.borrow().forward.clone();
    let (h, n, a) = (host.clone(), name.clone(), args.clone());
    let work = async move {
        let (host, name, args) = (h, n, a);
        // An untrusted app's process asks its host, with its bytes over the pipe.
        if let Some(forward) = forward.filter(|_| name != "sleep") {
            let mut args = args.clone();
            if let Some(b) = args["blob"].as_u64().and_then(|b| host.borrow().blobs.get(b)) {
                args["body"] = json!(crate::untrusted::hex(&b));
            }
            return match forward.call(name.clone(), args).await {
                Got::Value(mut v) if name == "fetch" => {
                    let body = crate::untrusted::unhex(v["body"].as_str().unwrap_or_default());
                    v["body"] = Value::Null;
                    v["blob"] = json!(host.borrow().blobs.put(task, body.into()));
                    Got::Value(v)
                }
                got => got,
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
                match fetch(client, &args, body).await {
                    Ok((mut head, bytes)) => {
                        head["blob"] = json!(host.borrow().blobs.put(task, bytes));
                        Got::Value(head)
                    }
                    Err(e) => Got::Failed(e),
                }
            }
            _ => Got::Failed(format!("no binding {name}")),
        }
    };
    ask(&host, task, &name, args, work)
}

/// A method of an actor, wherever it is: the binding's id; its answer comes as structured-clone bytes.
#[op2]
pub fn op_actor(
    state: &mut OpState,
    #[smi] task: u32,
    #[serde] to: crate::engine::ActorKey,
    #[string] method: String,
    #[buffer(copy)] args: Vec<u8>,
) -> Result<f64, JsErrorBox> {
    let host = host(state);
    if host.borrow().forward.is_some() {
        return Err(JsErrorBox::generic("an untrusted app reaches no actor"));
    }
    let (answer, wait) = tokio::sync::oneshot::channel();
    let record = json!({ "actor": [to.app, to.class, to.name], "method": method });
    host.borrow_mut().outgoing.push(crate::engine::Outgoing { to, method, args, answer });
    let work = async move {
        wait.await
            .map(|r| r.map(Got::Bytes).unwrap_or_else(Got::Failed))
            .unwrap_or_else(|_| Got::Failed("the actor's thread stopped".into()))
    };
    ask(&host, task as Task, "actor", record, work)
}

/// Records a binding that answered at once (its `order` is `u32::MAX`), or hands back what it got when replaying.
fn answered(
    state: &OpState,
    task: u32,
    name: &str,
    args: Value,
    now: impl FnOnce(&Shared) -> Got,
) -> Result<Got, JsErrorBox> {
    let host = host(state);
    let task = task as Task;
    let replay = host.borrow().tasks.get(&task).ok_or_else(killed)?.replay.clone();
    let got = match replay {
        Some(r) => r.take_sync(name),
        None => now(&host),
    };
    let mut h = host.borrow_mut();
    let running = h.tasks.get_mut(&task).ok_or_else(killed)?;
    running.calls += 1;
    let call = running.calls - 1;
    running.log.asked.push(Asked { call, order: u32::MAX, name: name.to_string(), args, got: got.clone() });
    Ok(got)
}

/// Refuses a binding only the host's own apps have: an untrusted app's process holds none of the host's state.
fn untrusted(state: &OpState) -> Result<(), JsErrorBox> {
    match host(state).borrow().forward {
        Some(_) => Err(JsErrorBox::generic("an untrusted app reaches the host only through its permissions")),
        None => Ok(()),
    }
}

/// The shared table: a value's structured-clone bytes, or none (empty).
#[op2]
#[buffer]
pub fn op_table_get(
    state: &mut OpState,
    #[smi] task: u32,
    #[string] table: &str,
    #[string] key: &str,
) -> Result<Vec<u8>, JsErrorBox> {
    untrusted(state)?;
    let got =
        answered(state, task, "table.get", json!([table, key]), |host| match host.borrow().table.get(table, key) {
            Some(v) => Got::Bytes(v.to_vec()),
            None => Got::Value(Value::Null),
        })?;
    match got {
        Got::Bytes(b) => Ok(b),
        Got::Value(_) => Ok(vec![]),
        Got::Failed(e) => Err(JsErrorBox::generic(e)),
        _ => Err(JsErrorBox::generic("replay: the task read the table where it didn't")),
    }
}

/// Puts a value in the shared table, or deletes it when `value` is empty.
#[op2(fast)]
pub fn op_table_put(
    state: &mut OpState,
    #[smi] task: u32,
    #[string] table: &str,
    #[string] key: &str,
    #[buffer] value: &[u8],
) -> Result<(), JsErrorBox> {
    untrusted(state)?;
    answered(state, task, "table.put", json!([table, key]), |host| {
        let h = host.borrow();
        if value.is_empty() {
            h.table.delete(table, key);
        } else {
            h.table.put(table, key, value);
        }
        Got::Value(Value::Null)
    })?;
    Ok(())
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
pub fn op_blob_make(state: &mut OpState, #[smi] task: u32, #[serde] parts: Vec<deno_core::JsBuffer>) -> u64 {
    let mut out = bytes::BytesMut::new();
    for p in &parts {
        out.extend_from_slice(p);
    }
    host(state).borrow().blobs.put(task as Task, out.freeze())
}

/// Nanoseconds since the Unix epoch.
#[op2(fast)]
#[bigint]
pub fn op_time(state: &mut OpState, #[smi] task: u32) -> Result<u64, JsErrorBox> {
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
pub fn op_random(state: &mut OpState, #[smi] task: u32) -> Result<f64, JsErrorBox> {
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
pub fn op_random_bytes(state: &mut OpState, #[smi] task: u32, #[buffer] out: &mut [u8]) -> Result<(), JsErrorBox> {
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

/// A task's promise settled: what it returned as structured-clone bytes, or why it threw.
#[op2(fast)]
pub fn op_settled(state: &mut OpState, #[smi] task: u32, ok: bool, #[buffer] value: &[u8]) {
    let answer = if ok { Ok(value.to_vec()) } else { Err(String::from_utf8_lossy(value).into_owned()) };
    host(state).borrow_mut().settled.push((task as Task, answer));
}

/// A WebAssembly module of the task's app, by its path: compiled by V8 once for every isolate in this process (the
/// compiled code shared between threads), its hash recorded so a replay takes the same one.
#[op2]
pub fn op_wasm<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    #[smi] task: u32,
    #[string] path: String,
) -> Result<v8::Local<'s, v8::Value>, JsErrorBox> {
    let host = deno_core::JsRuntime::op_state_from(scope).borrow().borrow::<Shared>().clone();
    let state = deno_core::JsRuntime::op_state_from(scope);
    let got = answered(&state.borrow(), task, "wasm", json!(path), |host| {
        let h = host.borrow();
        let code = h.tasks.get(&(task as Task)).map(|r| r.code);
        match code.and_then(|c| h.wasm_paths.get(&(c, path.clone()))) {
            Some(hash) => Got::Value(json!(hash)),
            None => Got::Failed(format!("no WebAssembly module {path}")),
        }
    })?;
    let hash = match got {
        Got::Value(v) => v.as_str().unwrap_or_default().to_string(),
        Got::Failed(e) => return Err(JsErrorBox::generic(e)),
        _ => return Err(JsErrorBox::generic("a wasm binding's result is a hash")),
    };
    let shared = crate::engine::COMPILED
        .lock()
        .unwrap()
        .get(&hash)
        .map(|c| v8::WasmModuleObject::from_compiled_module(scope, c));
    let module = match shared {
        Some(m) => m,
        None => {
            let bytes = host
                .borrow()
                .wasm
                .get(&hash)
                .cloned()
                .ok_or_else(|| JsErrorBox::generic(format!("no WebAssembly module {hash}")))?;
            let m = v8::WasmModuleObject::compile(scope, &bytes);
            if let Some(m) = m {
                crate::engine::COMPILED.lock().unwrap().insert(hash, m.get_compiled_module());
            }
            m
        }
    };
    module.map(Into::into).ok_or_else(|| JsErrorBox::generic(format!("{path} doesn't compile")))
}
