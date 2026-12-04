//! The needs a step is handed, as ops: each does its effect in the host, or, replaying, hands back what it got the
//! first time, in the order it came back; either way it's recorded with the step. A process killed while it waits has
//! each need it waits on cancelled, so nothing it asked for goes on after it.
use crate::engine::{Asked, Got, Shared};
use deno_core::{OpState, op2, v8};
use deno_error::JsErrorBox;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::RwLock;
use tokio::sync::Notify;

/// Cancels a step's needs.
#[derive(Default)]
pub struct Cancel {
    done: Cell<bool>,
    notify: Notify,
}

impl Cancel {
    pub fn cancel(&self) {
        self.done.set(true);
        self.notify.notify_waiters();
    }

    async fn wait(&self) {
        while !self.done.get() {
            self.notify.notified().await;
        }
    }
}

/// What a step got, handed back in the order it came back.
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
            return Got::Failed(format!("replay: the step asked for {name} where it didn't"));
        };
        if asked.name != name || &asked.args != args {
            return Got::Failed(format!("replay: the step asked for {name} {args} where it asked for {} {}", asked.name, asked.args));
        }
        while self.next.get() != asked.order {
            self.notify.notified().await;
        }
        self.next.set(asked.order + 1);
        self.notify.notify_waiters();
        asked.got.clone()
    }

    /// The next need the step asked for that answered at once.
    fn take_sync(&self, name: &str) -> Got {
        let i = self.sync.get();
        let found = self.asked.iter().filter(|a| a.order == u32::MAX).nth(i);
        self.sync.set(i + 1);
        match found {
            Some(a) if a.name == name => a.got.clone(),
            _ => Got::Failed(format!("replay: the step asked for {name} where it didn't")),
        }
    }
}

/// A table every process reads, on any thread: what ETS and persistent_term are for. Values are JSON.
#[derive(Default)]
pub struct Table {
    rows: RwLock<HashMap<(String, String), Value>>,
}

fn host(state: &OpState) -> Shared {
    state.borrow::<Shared>().clone()
}

fn killed() -> JsErrorBox {
    JsErrorBox::generic("killed")
}

pub fn kv_tables(db: &rusqlite::Connection) -> rusqlite::Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
}

fn kv(host: &Shared, name: &str, args: &Value) -> Result<Value, String> {
    let host = host.borrow();
    let db = &host.kv;
    let e = |e: rusqlite::Error| e.to_string();
    match name {
        "kv.get" => {
            let key = args.as_str().ok_or("a key is a string")?;
            let v: Option<String> = db
                .query_row("SELECT value FROM kv WHERE key = ?1", [key], |r| r.get(0))
                .map(Some)
                .or_else(|err| if matches!(err, rusqlite::Error::QueryReturnedNoRows) { Ok(None) } else { Err(err) })
                .map_err(e)?;
            Ok(v.map(|v| serde_json::from_str(&v).unwrap_or(Value::Null)).unwrap_or(Value::Null))
        }
        "kv.put" => {
            let key = args[0].as_str().ok_or("a key is a string")?;
            db.execute("INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = ?2", [key, &args[1].to_string()]).map_err(e)?;
            Ok(Value::Null)
        }
        "kv.delete" => {
            let key = args.as_str().ok_or("a key is a string")?;
            db.execute("DELETE FROM kv WHERE key = ?1", [key]).map_err(e)?;
            Ok(Value::Null)
        }
        "kv.list" => {
            let prefix = args.as_str().unwrap_or("");
            let mut stmt = db.prepare_cached("SELECT key, value FROM kv WHERE key >= ?1 AND key < ?1 || x'ff' ORDER BY key").map_err(e)?;
            let rows = stmt
                .query_map([prefix], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(e)?
                .map(|r| r.map(|(k, v)| json!([k, serde_json::from_str::<Value>(&v).unwrap_or(Value::Null)])))
                .collect::<Result<Vec<_>, _>>()
                .map_err(e)?;
            Ok(Value::Array(rows))
        }
        _ => Err(format!("no need {name}")),
    }
}

async fn fetch(args: &Value) -> Result<Value, String> {
    let url = args["url"].as_str().ok_or("fetch needs a url")?.to_string();
    let method = args["method"].as_str().unwrap_or("GET").to_string();
    let headers: Vec<(String, String)> = args["headers"]
        .as_object()
        .map(|h| h.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect())
        .unwrap_or_default();
    let body = args["body"].as_str().map(str::to_string);
    tokio::task::spawn_blocking(move || {
        // fetch answers with any status, as the Fetch standard does: a 401 is a Response, not an error.
        let agent: ureq::Agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
        let mut req = ureq::http::Request::builder().method(method.as_str()).uri(&url);
        for (k, v) in &headers {
            req = req.header(k, v);
        }
        let req = req.body(body.unwrap_or_default()).map_err(|e| e.to_string())?;
        let mut res = agent.run(req).map_err(|e| e.to_string())?;
        let status = res.status().as_u16();
        let headers: serde_json::Map<String, Value> =
            res.headers().iter().map(|(k, v)| (k.to_string(), Value::String(v.to_str().unwrap_or_default().to_string()))).collect();
        let text = res.body_mut().read_to_string().map_err(|e| e.to_string())?;
        Ok(json!({ "status": status, "headers": headers, "body": text }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A need that waits: its result comes back to the step when it's done.
#[op2]
#[serde]
pub async fn op_need(state: Rc<RefCell<OpState>>, #[smi] step: u32, #[string] name: String, #[serde] args: serde_json::Value) -> Result<serde_json::Value, JsErrorBox> {
    let host = host(&state.borrow());
    let (call, cancel, replay) = {
        let mut h = host.borrow_mut();
        let running = h.steps.get_mut(&step).ok_or_else(killed)?;
        running.calls += 1;
        (running.calls - 1, running.cancel.clone(), running.replay.clone())
    };
    let work = async {
        if let Some(replay) = &replay {
            return replay.take(call, &name, &args).await;
        }
        let r = match name.as_str() {
            "sleep" => {
                tokio::time::sleep(std::time::Duration::from_millis(args.as_u64().unwrap_or(0))).await;
                Ok(Value::Null)
            }
            "fetch" => fetch(&args).await,
            _ => kv(&host, &name, &args),
        };
        match r {
            Ok(v) => Got::Value(v),
            Err(e) => Got::Failed(e),
        }
    };
    let got = tokio::select! {
        got = work => got,
        _ = cancel.wait() => return Err(killed()),
    };
    let mut h = host.borrow_mut();
    let running = h.steps.get_mut(&step).ok_or_else(killed)?;
    running.returned += 1;
    running.log.asked.push(Asked { call, order: running.returned - 1, name, args, got: got.clone() });
    match got {
        Got::Value(v) => Ok(v),
        Got::Failed(e) => Err(JsErrorBox::generic(e)),
        _ => Err(JsErrorBox::generic("a need's result is a value")),
    }
}

/// Records a need that answered at once (its `order` is `u32::MAX`), or hands back what it got when replaying.
fn answered(state: &OpState, step: u32, name: &str, args: Value, now: impl FnOnce(&Shared) -> Got) -> Result<Got, JsErrorBox> {
    let host = host(state);
    let replay = host.borrow().steps.get(&step).ok_or_else(killed)?.replay.clone();
    let got = match replay {
        Some(r) => r.take_sync(name),
        None => now(&host),
    };
    let mut h = host.borrow_mut();
    let running = h.steps.get_mut(&step).ok_or_else(killed)?;
    running.calls += 1;
    let call = running.calls - 1;
    running.log.asked.push(Asked { call, order: u32::MAX, name: name.to_string(), args, got: got.clone() });
    Ok(got)
}

#[op2]
#[serde]
pub fn op_need_sync(state: &mut OpState, #[smi] step: u32, #[string] name: String, #[serde] args: serde_json::Value) -> Result<serde_json::Value, JsErrorBox> {
    let got = answered(state, step, &name, args.clone(), |host| {
        let r: Result<Value, String> = match name.as_str() {
            "self" => Ok(json!(host.borrow().steps.get(&step).map(|r| r.pid))),
            "spawn" => {
                let mut h = host.borrow_mut();
                let app = args.as_str().and_then(|a| h.apps.get(a).copied());
                match app {
                    Some(app) => {
                        let pid = h.pids.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        h.spawned.push((pid, app));
                        Ok(json!(pid))
                    }
                    None => Err(format!("no app {args}")),
                }
            }
            "table.get" => {
                let h = host.borrow();
                let key = (args[0].as_str().unwrap_or_default().to_string(), args[1].as_str().unwrap_or_default().to_string());
                Ok(h.table.rows.read().unwrap().get(&key).cloned().unwrap_or(Value::Null))
            }
            "table.put" => {
                let h = host.borrow();
                let key = (args[0].as_str().unwrap_or_default().to_string(), args[1].as_str().unwrap_or_default().to_string());
                h.table.rows.write().unwrap().insert(key, args[2].clone());
                Ok(Value::Null)
            }
            _ => Err(format!("no need {name}")),
        };
        match r {
            Ok(v) => Got::Value(v),
            Err(e) => Got::Failed(e),
        }
    })?;
    match got {
        Got::Value(v) => Ok(v),
        Got::Failed(e) => Err(JsErrorBox::generic(e)),
        _ => Err(JsErrorBox::generic("a need's result is a value")),
    }
}

#[op2(fast)]
pub fn op_send(state: &mut OpState, #[smi] step: u32, to: f64, #[buffer] msg: &[u8]) -> Result<(), JsErrorBox> {
    let host = host(state);
    let mut h = host.borrow_mut();
    let running = h.steps.get_mut(&step).ok_or_else(killed)?;
    running.log.sent.push((to as u64, msg.to_vec()));
    Ok(())
}

/// Nanoseconds since the Unix epoch.
#[op2(fast)]
#[bigint]
pub fn op_time(state: &mut OpState, #[smi] step: u32) -> Result<u64, JsErrorBox> {
    let got = answered(state, step, "time", Value::Null, |_| {
        Got::Time(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos() as u64)
    })?;
    match got {
        Got::Time(t) => Ok(t),
        _ => Err(JsErrorBox::generic("replay: the step asked for the time where it didn't")),
    }
}

#[op2(fast)]
pub fn op_random(state: &mut OpState, #[smi] step: u32) -> Result<f64, JsErrorBox> {
    let got = answered(state, step, "random", Value::Null, |_| {
        let mut b = [0u8; 8];
        getrandom::fill(&mut b).expect("the OS has randomness");
        Got::Number((u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64)
    })?;
    match got {
        Got::Number(n) => Ok(n),
        _ => Err(JsErrorBox::generic("replay: the step asked for a random number where it didn't")),
    }
}

#[op2(fast)]
pub fn op_random_bytes(state: &mut OpState, #[smi] step: u32, #[buffer] out: &mut [u8]) -> Result<(), JsErrorBox> {
    let len = out.len();
    let got = answered(state, step, "randomBytes", json!(len), |_| {
        let mut b = vec![0u8; len];
        getrandom::fill(&mut b).expect("the OS has randomness");
        Got::Bytes(b)
    })?;
    match got {
        Got::Bytes(b) if b.len() == len => {
            out.copy_from_slice(&b);
            Ok(())
        }
        _ => Err(JsErrorBox::generic("replay: the step asked for random bytes where it didn't")),
    }
}

/// A step's promise settled: `failed` is empty when it returned.
#[op2(fast)]
pub fn op_step_done(state: &mut OpState, #[smi] step: u32, #[string] failed: &str) {
    let failed = (!failed.is_empty()).then(|| failed.to_string());
    host(state).borrow_mut().ended.push((step, failed));
}

/// A WebAssembly module of the step's app, by its path: compiled by V8 once for every isolate in this process (the
/// compiled code shared between threads), its hash recorded so a replay takes the same one.
#[op2]
pub fn op_wasm<'s>(scope: &mut v8::PinScope<'s, '_>, #[smi] step: u32, #[string] path: String) -> Result<v8::Local<'s, v8::Value>, JsErrorBox> {
    let host = deno_core::JsRuntime::op_state_from(scope).borrow().borrow::<Shared>().clone();
    let state = deno_core::JsRuntime::op_state_from(scope);
    let got = answered(&state.borrow(), step, "wasm", json!(path), |host| {
        let h = host.borrow();
        let code = h.steps.get(&step).map(|r| r.code);
        match code.and_then(|c| h.wasm_paths.get(&(c, path.clone()))) {
            Some(hash) => Got::Value(json!(hash)),
            None => Got::Failed(format!("no WebAssembly module {path}")),
        }
    })?;
    let hash = match got {
        Got::Value(v) => v.as_str().unwrap_or_default().to_string(),
        Got::Failed(e) => return Err(JsErrorBox::generic(e)),
        _ => return Err(JsErrorBox::generic("a wasm need's result is a hash")),
    };
    let shared = crate::engine::COMPILED.lock().unwrap().get(&hash).map(|c| v8::WasmModuleObject::from_compiled_module(scope, c));
    let module = match shared {
        Some(m) => m,
        None => {
            let bytes = host.borrow().wasm.get(&hash).cloned().ok_or_else(|| JsErrorBox::generic(format!("no WebAssembly module {hash}")))?;
            let m = v8::WasmModuleObject::compile(scope, &bytes);
            if let Some(m) = m {
                crate::engine::COMPILED.lock().unwrap().insert(hash, m.get_compiled_module());
            }
            m
        }
    };
    module.map(Into::into).ok_or_else(|| JsErrorBox::generic(format!("{path} doesn't compile")))
}
