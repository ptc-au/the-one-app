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

/// An S3 bucket, as the network's: its address with the bucket's name as its path, and its keys.
pub struct Bucket {
    pub bucket: rusty_s3::Bucket,
    pub credentials: rusty_s3::Credentials,
    pub agent: ureq::Agent,
}

impl Bucket {
    pub fn new(address: &str, access_key_id: &str, secret_access_key: &str) -> anyhow::Result<Self> {
        let url = url::Url::parse(address)?;
        let name = url.path().trim_matches('/').to_string();
        let mut endpoint = url.clone();
        endpoint.set_path("/");
        let bucket = rusty_s3::Bucket::new(endpoint, rusty_s3::UrlStyle::Path, name, "auto")?;
        let agent = ureq::Agent::config_builder().http_status_as_error(false).build().into();
        Ok(Self { bucket, credentials: rusty_s3::Credentials::new(access_key_id, secret_access_key), agent })
    }

    /// Writes a blob only if there's none at `key`, as the database app's log is written.
    fn write(&self, key: &str, data: Vec<u8>) -> Result<(), String> {
        use rusty_s3::S3Action;
        let url = self.bucket.put_object(Some(&self.credentials), key).sign(std::time::Duration::from_secs(60));
        let req = ureq::http::Request::put(url.as_str()).header("If-None-Match", "*").body(data).map_err(|e| e.to_string())?;
        let res = self.agent.run(req).map_err(|e| e.to_string())?;
        match res.status().as_u16() {
            200 => Ok(()),
            412 => Err(format!("{key} was already written")),
            status => Err(format!("the bucket answered {status} for {key}")),
        }
    }
}

/// What the transaction just committed changed, as the database app logs it (`Database.Log.changed/1`): the pages
/// SQLite put in its write-ahead log (https://www.sqlite.org/fileformat2.html#the_write_ahead_log), each by its
/// number, and the file's size in pages, compressed; `None` where it changed nothing. The log is emptied after, so it
/// holds the next transaction alone.
fn changed(db: &rusqlite::Connection, file: &std::path::Path) -> Result<Option<Vec<u8>>, String> {
    use std::io::Write;
    let mut wal = file.as_os_str().to_owned();
    wal.push("-wal");
    let bytes = std::fs::read(&wal).unwrap_or_default();
    if bytes.len() < 32 {
        return Ok(None);
    }
    let page = u32::from_be_bytes(bytes[8..12].try_into().unwrap()) as usize;
    let salt = &bytes[16..24];
    let (mut pages, mut size, mut at) = (std::collections::BTreeMap::new(), 0u32, 32);
    while at + 24 + page <= bytes.len() && &bytes[at + 8..at + 16] == salt {
        let number = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
        let ends = u32::from_be_bytes(bytes[at + 4..at + 8].try_into().unwrap());
        pages.insert(number, &bytes[at + 24..at + 24 + page]);
        if ends > 0 {
            size = ends;
        }
        at += 24 + page;
    }
    let entry = if size == 0 {
        None
    } else {
        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        z.write_all(&size.to_be_bytes()).map_err(|e| e.to_string())?;
        for (number, data) in &pages {
            z.write_all(&number.to_be_bytes()).and_then(|_| z.write_all(data)).map_err(|e| e.to_string())?;
        }
        Some(z.finish().map_err(|e| e.to_string())?)
    };
    db.query_row("pragma wal_checkpoint(truncate)", [], |_| Ok(())).map_err(|e| e.to_string())?;
    Ok(entry)
}

/// The app's database: SQLite, a file of its own, opened as the database app opens one.
fn database<'h>(h: &'h mut crate::engine::Host, app: crate::scheduler::App) -> Result<&'h rusqlite::Connection, String> {
    if !h.dbs.contains_key(&app) {
        let name = h.apps.iter().find(|(_, a)| **a == app).map(|(n, _)| n.clone()).ok_or("no app")?;
        let db = match &h.db_dir {
            Some(dir) => rusqlite::Connection::open(dir.join(format!("{name}.sqlite"))),
            None => rusqlite::Connection::open_in_memory(),
        }
        .map_err(|e| e.to_string())?;
        db.execute_batch("pragma journal_mode = wal; pragma synchronous = off; pragma wal_autocheckpoint = 0; pragma busy_timeout = 5000; create table if not exists runtime_schema (n integer not null)")
            .map_err(|e| e.to_string())?;
        h.dbs.insert(app, db);
    }
    Ok(&h.dbs[&app])
}

/// Starts a transaction, first running each statement of `schema` the database hasn't run, as the database app does.
fn db_begin(db: &rusqlite::Connection, schema: &Value) -> Result<Value, String> {
    let e = |e: rusqlite::Error| e.to_string();
    db.execute_batch("begin immediate").map_err(e)?;
    let ran: i64 = db.query_row("select count(*) from runtime_schema", [], |r| r.get(0)).map_err(e)?;
    let ran = ran as usize;
    for statement in schema.as_array().map(|a| &a[ran.min(a.len())..]).unwrap_or_default() {
        db.execute_batch(statement.as_str().ok_or("a schema is SQL statements")?).map_err(e)?;
        db.execute("insert into runtime_schema (n) values (1)", []).map_err(e)?;
    }
    Ok(Value::Null)
}

/// One SQL statement with a `?` for each value: its rows, each an object from a column's name to its value.
fn db_query(db: &rusqlite::Connection, args: &Value) -> Result<Value, String> {
    use rusqlite::types::{Value as Sql, ValueRef};
    let e = |e: rusqlite::Error| e.to_string();
    let sql = args[0].as_str().ok_or("a query is SQL")?;
    let values: Vec<Sql> = args[1]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|v| match v {
                    Value::Null => Sql::Null,
                    Value::Bool(b) => Sql::Integer(*b as i64),
                    Value::Number(n) => n.as_i64().map(Sql::Integer).unwrap_or_else(|| Sql::Real(n.as_f64().unwrap_or_default())),
                    Value::String(s) => Sql::Text(s.clone()),
                    other => Sql::Text(other.to_string()),
                })
                .collect()
        })
        .unwrap_or_default();
    let mut stmt = db.prepare_cached(sql).map_err(e)?;
    let names: Vec<String> = stmt.column_names().map(|n| n.to_string()).collect();
    let mut rows = stmt.query(rusqlite::params_from_iter(values)).map_err(e)?;
    let mut out = vec![];
    while let Some(row) = rows.next().map_err(e)? {
        let mut obj = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            let v = match row.get_ref(i).map_err(e)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(f) => json!(f),
                ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
                ValueRef::Blob(b) => json!(b),
            };
            obj.insert(name.clone(), v);
        }
        out.push(Value::Object(obj));
    }
    Ok(Value::Array(out))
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
            // The step's write, logged in the bucket before its transaction answers.
            "db.log" => {
                let (bucket, write) = {
                    let mut h = host.borrow_mut();
                    (h.bucket.clone(), h.logging.remove(&step))
                };
                match (bucket, write) {
                    (Some(bucket), Some((key, data))) => {
                        tokio::task::spawn_blocking(move || bucket.write(&key, data)).await.map_err(|e| e.to_string()).and_then(|r| r).map(|_| Value::Null)
                    }
                    _ => Err("no write to log".to_string()),
                }
            }
            _ => Err(format!("no need {name}")),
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
            "db.begin" | "db.query" | "db.commit" | "db.rollback" => {
                let mut h = host.borrow_mut();
                let app = h.steps.get(&step).map(|r| r.app).unwrap_or_default();
                let name_of = h.apps.iter().find(|(_, a)| **a == app).map(|(n, _)| n.clone()).unwrap_or_default();
                let file = h.db_dir.as_ref().filter(|_| h.bucket.is_some()).map(|d| d.join(format!("{name_of}.sqlite")));
                let mut entry = None;
                let r = database(&mut h, app).and_then(|db| match name.as_str() {
                    "db.begin" => db_begin(db, &args),
                    "db.query" => db_query(db, &args),
                    // Where there's a bucket, what the transaction changed waits to be logged there (`db.log`), and
                    // the commit says so.
                    "db.commit" => {
                        db.execute_batch("commit").map_err(|e| e.to_string())?;
                        if let Some(file) = &file {
                            entry = changed(db, file)?;
                        }
                        Ok(Value::Null)
                    }
                    _ => db.execute_batch("rollback").map(|_| Value::Null).map_err(|e| e.to_string()),
                });
                match (r, entry) {
                    (Ok(_), Some(entry)) => {
                        let number = h.logged.entry(app).or_insert(0);
                        *number += 1;
                        let key = format!("runtime/{name_of}/log/{number:016}");
                        h.logging.insert(step, (key, entry));
                        Ok(json!(true))
                    }
                    (r, _) => r,
                }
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
