//! One thread's isolate and the processes it runs: the scheduler's actions done in V8, each need a step asks for done
//! by the host and recorded, a step that runs too long cut off by V8's `TerminateExecution`, and app code loaded as ES
//! modules by content, beside older versions until no process holds them.
use crate::modules::Modules;
use crate::scheduler::{Action, App, Code, Event, Pid, Restarts, Scheduler, Step, Why};
use crate::{needs, watchdog::Watchdog};
use deno_core::{JsRuntime, PollEventLoopOptions, RuntimeOptions, v8};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

/// A need's result as a step got it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum Got {
    Value(serde_json::Value),
    Time(u64),
    Number(f64),
    Bytes(Vec<u8>),
    Failed(String),
}

/// A need a step asked for: the `call`-th it made, `order`-th to come back.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Asked {
    pub call: u32,
    pub order: u32,
    pub name: String,
    pub args: serde_json::Value,
    pub got: Got,
}

/// All a step was handed and did, enough to run it again exactly, on any machine that has its code.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct StepLog {
    pub pid: Pid,
    pub step: Step,
    /// The code it ran on, by content.
    pub code: String,
    pub msg: Vec<u8>,
    pub before: Vec<u8>,
    pub after: Vec<u8>,
    pub asked: Vec<Asked>,
    pub sent: Vec<(Pid, Vec<u8>)>,
    pub failed: Option<String>,
}

/// A process on its way to another thread: all of it but its code, which that thread has by hash.
pub struct Moved {
    pub pid: Pid,
    pub app: String,
    pub state: Vec<u8>,
    pub mailbox: std::collections::VecDeque<Vec<u8>>,
    pub monitors: std::collections::BTreeSet<Pid>,
}

/// A step in flight.
pub struct Running {
    pub pid: Pid,
    pub app: App,
    pub code: Code,
    pub log: StepLog,
    pub cancel: Rc<needs::Cancel>,
    pub replay: Option<Rc<needs::Replay>>,
    pub calls: u32,
    pub returned: u32,
}

/// What the ops share with the engine, in the isolate's `OpState`.
pub struct Host {
    pub steps: HashMap<Step, Running>,
    /// Steps whose promise settled, and why one failed.
    pub ended: Vec<(Step, Option<String>)>,
    pub sent: Vec<(Pid, Vec<u8>)>,
    pub spawned: Vec<(Pid, App)>,
    pub apps: HashMap<String, App>,
    /// Each app's database, opened when it's first used, in `db_dir` (in memory without one).
    pub dbs: HashMap<App, rusqlite::Connection>,
    pub db_dir: Option<std::path::PathBuf>,
    pub bucket: Option<Arc<needs::Bucket>>,
    /// Each app's last log entry's number, and each step's write waiting to be logged.
    pub logged: HashMap<App, u64>,
    pub logging: HashMap<Step, (String, Vec<u8>)>,
    pub table: Arc<needs::Table>,
    pub actors: Option<Arc<crate::actor::ActorHost>>,
    pub pids: Arc<std::sync::atomic::AtomicU64>,
    /// WebAssembly modules' bytes by hash, and each version's by path.
    pub wasm: HashMap<String, Vec<u8>>,
    pub wasm_paths: HashMap<(Code, String), String>,
}

/// WebAssembly modules V8 compiled, by hash, for every isolate in the process.
pub static COMPILED: std::sync::LazyLock<std::sync::Mutex<HashMap<String, v8::CompiledWasmModule>>> = std::sync::LazyLock::new(Default::default);

pub type Shared = Rc<RefCell<Host>>;

deno_core::extension!(
    one_runtime,
    deps = [deno_web, deno_crypto],
    ops = [
        needs::op_need,
        needs::op_need_sync,
        needs::op_send,
        needs::op_time,
        needs::op_random,
        needs::op_random_bytes,
        needs::op_step_done,
        needs::op_wasm,
    ],
    esm_entry_point = "ext:one_runtime/runtime.js",
    esm = [dir "js", "runtime.js"],
);

struct Fns {
    run: v8::Global<v8::Function>,
    upgrade: v8::Global<v8::Function>,
    init: v8::Global<v8::Function>,
    forget: v8::Global<v8::Function>,
    code: v8::Global<v8::Function>,
    drop: v8::Global<v8::Function>,
    save: v8::Global<v8::Function>,
    load: v8::Global<v8::Function>,
    encode: v8::Global<v8::Function>,
    decode: v8::Global<v8::Function>,
}

pub struct Options {
    /// How long a step's JS may run before it's cut off.
    pub cut_off: Duration,
    pub restarts: Restarts,
    /// Whether each step's state before and after is kept with what it was handed, to replay it.
    pub record: bool,
    /// The folder each app's database is kept in, as `<app>.sqlite`; in memory without one.
    pub db: Option<std::path::PathBuf>,
    /// The bucket each write to a database is logged in before its transaction answers, as the database app's is;
    /// none without one.
    pub bucket: Option<needs::Bucket>,
    pub table: Arc<needs::Table>,
    pub actors: Option<Arc<crate::actor::ActorHost>>,
    pub pids: Arc<std::sync::atomic::AtomicU64>,
    pub snapshot: Option<&'static [u8]>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            cut_off: Duration::from_millis(50),
            restarts: Restarts { max: 3, window: 5_000 },
            record: false,
            db: None,
            bucket: None,
            table: Arc::default(),
            actors: None,
            pids: Arc::new(1.into()),
            snapshot: None,
        }
    }
}

pub struct Engine {
    pub js: JsRuntime,
    pub host: Shared,
    pub sched: Scheduler<Vec<u8>>,
    pub modules: Modules,
    pub record: bool,
    pub log: Vec<StepLog>,
    /// What steps sent to pid 0: the world outside the runtime, as a caller of a tool.
    pub outside: Vec<Vec<u8>>,
    /// What steps sent to processes on other threads.
    pub remote: Vec<(Pid, Vec<u8>)>,
    /// Processes that left for another thread.
    pub left: Vec<Moved>,
    fns: Fns,
    watchdog: Watchdog,
    started: std::time::Instant,
}

mod sources {
    include!(concat!(env!("OUT_DIR"), "/sources.rs"));
}

/// An extension with its JavaScript from the binary, where deno_core would read it from the folder it was built in.
fn embedded(mut ext: deno_core::Extension) -> deno_core::Extension {
    let embed = |files: &mut std::borrow::Cow<'static, [deno_core::ExtensionFileSource]>| {
        let fixed: Vec<_> = files
            .iter()
            .map(|f| match &f.code {
                #[allow(deprecated)]
                deno_core::ExtensionFileSourceCode::LoadedFromFsDuringSnapshot(path) => {
                    match sources::SOURCES.iter().find(|(p, _)| p == path) {
                        Some((_, code)) => deno_core::ExtensionFileSource::new_computed(f.specifier, Arc::from(*code)),
                        None => panic!("{path} isn't in the binary (build.rs)"),
                    }
                }
                _ => f.clone(),
            })
            .collect();
        *files = fixed.into();
    };
    embed(&mut ext.js_files);
    embed(&mut ext.esm_files);
    embed(&mut ext.lazy_loaded_js_files);
    embed(&mut ext.lazy_loaded_esm_files);
    ext
}

pub fn extensions() -> Vec<deno_core::Extension> {
    vec![
        embedded(deno_webidl::deno_webidl::init()),
        embedded(deno_web::deno_web::init(Arc::new(deno_web::BlobStore::default()), None, Default::default(), Default::default())),
        embedded(deno_crypto::deno_crypto::init(None)),
        embedded(one_runtime::init()),
    ]
}

/// A V8 startup snapshot of the runtime with its globals made, for a device to make once and start from.
/// It's made on a thread of its own, outside any async runtime, as deno_core starts one for it.
pub fn snapshot() -> anyhow::Result<Vec<u8>> {
    std::thread::spawn(make_snapshot).join().map_err(|_| anyhow::anyhow!("making the snapshot panicked"))?
}

fn make_snapshot() -> anyhow::Result<Vec<u8>> {
    let out = deno_core::snapshot::create_snapshot(
        deno_core::snapshot::CreateSnapshotOptions {
            cargo_manifest_dir: env!("CARGO_MANIFEST_DIR"),
            startup_snapshot: None,
            skip_op_registration: false,
            extensions: extensions(),
            extension_transpiler: None,
            with_runtime_cb: None,
        },
        None,
    )?;
    Ok(out.output.to_vec())
}

impl Engine {
    pub fn new(options: Options) -> anyhow::Result<Self> {
        let mut js = JsRuntime::new(RuntimeOptions {
            extensions: extensions(),
            startup_snapshot: options.snapshot,
            ..Default::default()
        });
        let host = Rc::new(RefCell::new(Host {
            steps: HashMap::new(),
            ended: vec![],
            sent: vec![],
            spawned: vec![],
            apps: HashMap::new(),
            dbs: HashMap::new(),
            db_dir: options.db,
            bucket: options.bucket.map(Arc::new),
            logged: HashMap::new(),
            logging: HashMap::new(),
            table: options.table,
            actors: options.actors,
            pids: options.pids,
            wasm: HashMap::new(),
            wasm_paths: HashMap::new(),
        }));
        js.op_state().borrow_mut().put::<Shared>(host.clone());
        let fns = {
            let global = js.execute_script("<runtime>", "globalThis[Symbol.for('one.runtime')]")?;
            deno_core::scope!(scope, &mut js);
            let obj: v8::Local<v8::Object> = v8::Local::new(scope, global).try_into()?;
            let get = |name: &str| -> anyhow::Result<v8::Global<v8::Function>> {
                let key = v8::String::new(scope, name).unwrap();
                let f: v8::Local<v8::Function> = obj.get(scope, key.into()).unwrap().try_into()?;
                Ok(v8::Global::new(scope, f))
            };
            Fns {
                run: get("run")?,
                upgrade: get("upgrade")?,
                init: get("init")?,
                forget: get("forget")?,
                code: get("code")?,
                drop: get("drop")?,
                save: get("save")?,
                load: get("load")?,
                encode: get("encode")?,
                decode: get("decode")?,
            }
        };
        let watchdog = Watchdog::start(js.v8_isolate().thread_safe_handle(), options.cut_off);
        Ok(Self {
            js,
            host,
            sched: Scheduler::new(options.restarts),
            modules: Modules::default(),
            record: options.record,
            log: vec![],
            outside: vec![],
            remote: vec![],
            left: vec![],
            fns,
            watchdog,
            started: std::time::Instant::now(),
        })
    }

    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    /// An app's id here, made on first use.
    pub fn app(&mut self, name: &str) -> App {
        let mut host = self.host.borrow_mut();
        let next = host.apps.len() as App + 1;
        *host.apps.entry(name.to_string()).or_insert(next)
    }

    /// Loads a version of an app its publisher signed, its files from `store`.
    pub fn load_signed(&mut self, store: &crate::code::Store, signed: &crate::code::Signed, trusted: &[ed25519_dalek::VerifyingKey]) -> anyhow::Result<Code> {
        let manifest = signed.verify(trusted)?;
        let files = store.files(manifest)?;
        self.load(&manifest.app, &files, &manifest.entry)
    }

    /// Loads a version of an app, its files by path, and moves its processes to it at their next message.
    pub fn load(&mut self, app: &str, files: &BTreeMap<String, Vec<u8>>, entry: &str) -> anyhow::Result<Code> {
        let app = self.app(app);
        let code = {
            deno_core::scope!(scope, &mut self.js);
            self.modules.load(scope, files, entry)?
        };
        for (path, bytes) in files.iter().filter(|(p, _)| p.ends_with(".wasm")) {
            let hash = crate::modules::hex(&crate::modules::sha256(bytes));
            let mut host = self.host.borrow_mut();
            host.wasm.insert(hash.clone(), bytes.clone());
            host.wasm_paths.insert((code, path.clone()), hash);
        }
        if self.modules.fresh(code) {
            let ns = self.modules.namespace(code);
            self.call(|scope, fns| {
                let id = v8::Integer::new_from_unsigned(scope, code).into();
                let ns = v8::Local::new(scope, ns).into();
                (fns.code.clone(), vec![id, ns])
            })?;
        }
        let actions = self.sched.step(Event::Load { app, code });
        self.apply(actions)?;
        Ok(code)
    }

    pub fn spawn(&mut self, app: &str) -> anyhow::Result<Pid> {
        let app = self.app(app);
        let pid = self.host.borrow().pids.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let actions = self.sched.step(Event::Spawn { pid, app });
        self.apply(actions)?;
        Ok(pid)
    }

    pub fn deliver(&mut self, to: Pid, msg: Vec<u8>) {
        let actions = self.sched.step(Event::Deliver { to, msg });
        debug_assert!(actions.is_empty());
    }

    /// Hands a process to another thread, unless it's mid-step.
    pub fn leave(&mut self, pid: Pid) -> anyhow::Result<Option<Moved>> {
        let actions = self.sched.step(Event::Leave { pid });
        self.apply(actions)?;
        Ok(self.left.pop())
    }

    /// Takes a process from another thread.
    pub fn adopt(&mut self, moved: Moved) -> anyhow::Result<()> {
        let app = self.app(&moved.app);
        let load = self.fns.load.clone();
        let (pid, state) = (moved.pid, moved.state);
        self.call(|scope, _| {
            let len = state.len();
            let store = v8::ArrayBuffer::new_backing_store_from_vec(state).make_shared();
            let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
            (load, vec![v8::Number::new(scope, pid as f64).into(), v8::Uint8Array::new(scope, buffer, 0, len).unwrap().into()])
        })?;
        let actions = self.sched.step(Event::Adopt { pid, app, mailbox: moved.mailbox, monitors: moved.monitors });
        self.apply(actions)
    }

    pub fn monitor(&mut self, watcher: Pid, pid: Pid) -> anyhow::Result<()> {
        let actions = self.sched.step(Event::Monitor { watcher, pid });
        self.apply(actions)
    }

    pub fn kill(&mut self, pid: Pid) -> anyhow::Result<()> {
        let actions = self.sched.step(Event::Kill { pid });
        self.apply(actions)
    }

    /// Structured-clone bytes of a JSON value, as a message.
    pub fn message(&mut self, json: &serde_json::Value) -> anyhow::Result<Vec<u8>> {
        let encode = self.fns.encode.clone();
        let text = json.to_string();
        let value = self.call(|scope, _| (encode, vec![v8::String::new(scope, &text).unwrap().into()]))?;
        deno_core::scope!(scope, &mut self.js);
        let v = v8::Local::new(scope, value);
        bytes(v)
    }

    /// A process's state, as structured-clone bytes.
    pub fn state(&mut self, pid: Pid) -> anyhow::Result<Vec<u8>> {
        let save = self.fns.save.clone();
        let v = self.call(|scope, _| (save, vec![v8::Number::new(scope, pid as f64).into()]))?;
        deno_core::scope!(scope, &mut self.js);
        let v = v8::Local::new(scope, v);
        bytes(v)
    }

    /// A process's state, as JSON.
    pub fn state_json(&mut self, pid: Pid) -> anyhow::Result<serde_json::Value> {
        let state = self.state(pid)?;
        self.decode(&state)
    }

    pub fn decode(&mut self, bytes: &[u8]) -> anyhow::Result<serde_json::Value> {
        let decode = self.fns.decode.clone();
        let bytes = bytes.to_vec();
        let v = self.call(|scope, _| {
            let len = bytes.len();
            let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
            let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
            (decode, vec![v8::Uint8Array::new(scope, buffer, 0, len).unwrap().into()])
        })?;
        deno_core::scope!(scope, &mut self.js);
        let s = v8::Local::new(scope, v).to_rust_string_lossy(scope);
        Ok(serde_json::from_str(&s)?)
    }

    /// Calls one of the runtime's functions, with the watchdog on: `None` if it was cut off.
    fn call(
        &mut self,
        args: impl for<'s, 'i> FnOnce(&mut v8::PinScope<'s, 'i>, &Fns) -> (v8::Global<v8::Function>, Vec<v8::Local<'s, v8::Value>>),
    ) -> anyhow::Result<v8::Global<v8::Value>> {
        match self.call_cut(args)? {
            Some(v) => Ok(v),
            None => anyhow::bail!("cut off"),
        }
    }

    fn call_cut(
        &mut self,
        args: impl for<'s, 'i> FnOnce(&mut v8::PinScope<'s, 'i>, &Fns) -> (v8::Global<v8::Function>, Vec<v8::Local<'s, v8::Value>>),
    ) -> anyhow::Result<Option<v8::Global<v8::Value>>> {
        let fns = &self.fns;
        let watchdog = &self.watchdog;
        deno_core::scope!(scope, &mut self.js);
        let (f, argv) = args(scope, fns);
        v8::tc_scope!(let tc, scope);
        let f = v8::Local::new(tc, f);
        let recv = v8::undefined(tc).into();
        watchdog.enter();
        let result = f.call(tc, recv, &argv);
        watchdog.leave();
        if watchdog.fired() {
            tc.cancel_terminate_execution();
            return Ok(None);
        }
        match result {
            Some(v) => Ok(Some(v8::Global::new(tc, v))),
            None => {
                let e = tc.exception().map(|e| e.to_rust_string_lossy(tc)).unwrap_or_default();
                anyhow::bail!("{e}")
            }
        }
    }

    pub fn apply(&mut self, actions: Vec<Action<Vec<u8>>>) -> anyhow::Result<()> {
        for action in actions {
            match action {
                Action::Init { pid, code } => {
                    let init = self.fns.init.clone();
                    let r = self.call_cut(|scope, _| {
                        (init, vec![v8::Number::new(scope, pid as f64).into(), v8::Integer::new_from_unsigned(scope, code).into()])
                    })?;
                    if !r.is_some_and(|v| self.is_true(&v)) {
                        let actions = self.sched.step(Event::Kill { pid });
                        self.apply(actions)?;
                    }
                }
                Action::Run { pid, step, code, msg } => self.run(pid, step, code, msg)?,
                Action::Upgrade { pid, code, from } => {
                    let upgrade = self.fns.upgrade.clone();
                    self.call(|scope, _| {
                        (
                            upgrade,
                            vec![
                                v8::Number::new(scope, pid as f64).into(),
                                v8::Integer::new_from_unsigned(scope, code).into(),
                                v8::Integer::new_from_unsigned(scope, from).into(),
                            ],
                        )
                    })?;
                }
                Action::Cancel { step } => {
                    if let Some(running) = self.host.borrow_mut().steps.remove(&step) {
                        running.cancel.cancel();
                    }
                }
                Action::Forget { pid } => {
                    let forget = self.fns.forget.clone();
                    self.call(|scope, _| (forget, vec![v8::Number::new(scope, pid as f64).into()]))?;
                }
                Action::Down { to, pid, why } => {
                    let why = match why {
                        Why::Failed => "failed",
                        Why::Killed => "killed",
                    };
                    let msg = self.message(&serde_json::json!({ "down": pid, "why": why }))?;
                    self.host.borrow_mut().sent.push((to, msg));
                }
                Action::Left { pid, app, mailbox, monitors } => {
                    let state = self.state(pid)?;
                    let forget = self.fns.forget.clone();
                    self.call(|scope, _| (forget, vec![v8::Number::new(scope, pid as f64).into()]))?;
                    let app = self.host.borrow().apps.iter().find(|(_, a)| **a == app).map(|(n, _)| n.clone()).unwrap_or_default();
                    self.left.push(Moved { pid, app, state, mailbox, monitors });
                }
                Action::Drop { code } => {
                    let drop = self.fns.drop.clone();
                    self.call(|scope, _| (drop, vec![v8::Integer::new_from_unsigned(scope, code).into()]))?;
                    self.modules.drop(code);
                }
            }
        }
        Ok(())
    }

    fn is_true(&mut self, v: &v8::Global<v8::Value>) -> bool {
        deno_core::scope!(scope, &mut self.js);
        v8::Local::new(scope, v).is_true()
    }

    fn run(&mut self, pid: Pid, step: Step, code: Code, msg: Vec<u8>) -> anyhow::Result<()> {
        self.run_with(pid, step, code, msg, None)
    }

    fn run_with(&mut self, pid: Pid, step: Step, code: Code, msg: Vec<u8>, replay: Option<Rc<needs::Replay>>) -> anyhow::Result<()> {
        let before = if self.record && replay.is_none() { self.state(pid)? } else { vec![] };
        let app = self.sched.procs.get(&pid).map(|p| p.app).unwrap_or_default();
        let log = StepLog {
            pid,
            step,
            code: self.modules.hash(code),
            msg: msg.clone(),
            before,
            after: vec![],
            asked: vec![],
            sent: vec![],
            failed: None,
        };
        self.host.borrow_mut().steps.insert(
            step,
            Running { pid, app, code, log, cancel: Rc::new(needs::Cancel::default()), replay, calls: 0, returned: 0 },
        );
        let run = self.fns.run.clone();
        let r = self.call_cut(|scope, _| {
            let len = msg.len();
            let store = v8::ArrayBuffer::new_backing_store_from_vec(msg).make_shared();
            let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
            let msg = v8::Uint8Array::new(scope, buffer, 0, len).unwrap().into();
            (
                run,
                vec![
                    v8::Number::new(scope, pid as f64).into(),
                    v8::Integer::new_from_unsigned(scope, step).into(),
                    v8::Integer::new_from_unsigned(scope, code).into(),
                    msg,
                ],
            )
        });
        let outcome = match r {
            Ok(None) => Some(Some("cut off".to_string())),
            Err(e) => Some(Some(e.to_string())),
            Ok(Some(v)) => {
                deno_core::scope!(scope, &mut self.js);
                let v = v8::Local::new(scope, v);
                if v.is_true() {
                    Some(None)
                } else if v.is_false() {
                    None
                } else {
                    Some(Some(v.to_rust_string_lossy(scope)))
                }
            }
        };
        if let Some(failed) = outcome {
            self.ended(step, failed)?;
        }
        Ok(())
    }

    /// A step ended: what it sent goes out, its log is kept, and its process takes its next message.
    fn ended(&mut self, step: Step, failed: Option<String>) -> anyhow::Result<()> {
        let Some(running) = self.host.borrow_mut().steps.remove(&step) else { return Ok(()) };
        let mut log = running.log;
        log.failed = failed.clone();
        if failed.is_none() && running.replay.is_none() {
            for (to, msg) in log.sent.clone() {
                self.host.borrow_mut().sent.push((to, msg));
            }
        }
        if self.record || running.replay.is_some() {
            if failed.is_none() {
                log.after = self.state(running.pid)?;
            }
            self.log.push(log);
        }
        if running.replay.is_some() {
            return Ok(());
        }
        let event = match failed {
            None => Event::Done { step },
            Some(_) => Event::Failed { step, now: self.now_ms() },
        };
        let actions = self.sched.step(event);
        self.apply(actions)
    }

    /// Runs ready processes and the event loop once: whether anything is left to do.
    pub fn turn(&mut self, cx: &mut Context, budget: usize) -> anyhow::Result<bool> {
        for _ in 0..budget {
            let actions = self.sched.step(Event::Next);
            if actions.is_empty() {
                break;
            }
            self.apply(actions)?;
            self.route();
        }
        self.watchdog.enter();
        let polled = self.js.poll_event_loop(cx, PollEventLoopOptions::default());
        self.watchdog.leave();
        if self.watchdog.fired() {
            let blamed = self.blame();
            self.js.v8_isolate().cancel_terminate_execution();
            if let Some(step) = blamed {
                self.ended(step, Some("cut off".into()))?;
            }
        } else if let Poll::Ready(Err(e)) = polled {
            anyhow::bail!("{e}");
        }
        let ended: Vec<_> = std::mem::take(&mut self.host.borrow_mut().ended);
        for (step, failed) in ended {
            self.ended(step, failed)?;
        }
        self.route();
        Ok(!self.sched.ready.is_empty() || !self.host.borrow().steps.is_empty())
    }

    /// The step whose code was running when the watchdog cut it off.
    fn blame(&mut self) -> Option<Step> {
        deno_core::scope!(scope, &mut self.js);
        let data = scope.get_continuation_preserved_embedder_data();
        data.is_number().then(|| data.uint32_value(scope)).flatten()
    }

    /// Delivers what steps sent to processes here, and starts what they spawned.
    fn route(&mut self) {
        let sent: Vec<_> = std::mem::take(&mut self.host.borrow_mut().sent);
        for (to, msg) in sent {
            if to == 0 {
                self.outside.push(msg);
            } else if self.sched.procs.contains_key(&to) {
                self.deliver(to, msg);
            } else {
                self.remote.push((to, msg));
            }
        }
        let spawned: Vec<_> = std::mem::take(&mut self.host.borrow_mut().spawned);
        for (pid, app) in spawned {
            let actions = self.sched.step(Event::Spawn { pid, app });
            let _ = self.apply(actions);
        }
    }

    /// Runs until no process has mail and no step waits.
    pub async fn settle(&mut self) -> anyhow::Result<()> {
        std::future::poll_fn(|cx| match self.turn(cx, 1024) {
            Err(e) => Poll::Ready(Err(e)),
            Ok(false) => Poll::Ready(Ok(())),
            Ok(true) if !self.sched.ready.is_empty() => {
                cx.waker().wake_by_ref();
                Poll::Pending
            }
            Ok(true) => Poll::Pending,
        })
        .await
    }

    /// Runs a recorded step again, on the code it ran on, with what it was handed: the state it left and what it sent.
    pub async fn replay(&mut self, log: &StepLog) -> anyhow::Result<StepLog> {
        let code = self.modules.by_hash(&log.code).ok_or_else(|| anyhow::anyhow!("no code {}", log.code))?;
        let pid = log.pid;
        let load = self.fns.load.clone();
        let before = log.before.clone();
        self.call(|scope, _| {
            let len = before.len();
            let store = v8::ArrayBuffer::new_backing_store_from_vec(before).make_shared();
            let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
            (load, vec![v8::Number::new(scope, pid as f64).into(), v8::Uint8Array::new(scope, buffer, 0, len).unwrap().into()])
        })?;
        let step = u32::MAX - self.log.len() as u32;
        let replay = Rc::new(needs::Replay::new(log.asked.clone()));
        self.run_with(pid, step, code, log.msg.clone(), Some(replay))?;
        std::future::poll_fn(|cx| {
            if self.log.last().is_some_and(|l| l.step == step) {
                return Poll::Ready(Ok(()));
            }
            match self.turn(cx, 0) {
                Err(e) => Poll::Ready(Err(e)),
                Ok(_) => {
                    if self.log.last().is_some_and(|l| l.step == step) {
                        Poll::Ready(Ok(()))
                    } else {
                        Poll::Pending
                    }
                }
            }
        })
        .await?;
        Ok(self.log.pop().expect("the replayed step's log"))
    }

    pub fn heap(&mut self) -> v8::HeapStatistics {
        self.js.v8_isolate().get_heap_statistics()
    }
}

/// A Uint8Array's bytes.
pub fn bytes(v: v8::Local<v8::Value>) -> anyhow::Result<Vec<u8>> {
    let a: v8::Local<v8::ArrayBufferView> = v.try_into()?;
    let mut out = vec![0; a.byte_length()];
    a.copy_contents(&mut out);
    Ok(out)
}
