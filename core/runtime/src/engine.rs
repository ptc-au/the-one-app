//! One thread's isolate and the calls and actors it runs: the scheduler's actions done in V8, each binding a task asks
//! for done by the host and recorded, JavaScript that runs too long cut off by V8's `TerminateExecution`, an isolate
//! that reaches its heap limit made again, and app code loaded as ES modules by content, beside older versions until
//! nothing holds them.
use crate::bindings::{self, ActorWaits, Blobs, Table, WaitGuard};
use crate::modules::Modules;
use crate::scheduler::{Action, ActorId, App, Binding, Code, Event, Scheduler, Task, Why};
use crate::watchdog::Watchdog;
use deno_core::{JsRuntime, PollEventLoopOptions, RuntimeOptions, v8};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::sync::oneshot;

/// A binding's result as a task got it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub enum Got {
    Value(serde_json::Value),
    Time(u64),
    Number(f64),
    Bytes(Vec<u8>),
    Failed(String),
}

/// A binding a task asked for: the `call`-th it made, `order`-th to come back.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Asked {
    pub call: u32,
    pub order: u32,
    pub name: String,
    pub args: serde_json::Value,
    pub got: Got,
}

/// All a call was handed and did, enough to run it again exactly, on any machine that has its code.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct CallLog {
    pub task: Task,
    /// The code it ran on, by content.
    pub code: String,
    pub function: String,
    pub args: Vec<u8>,
    pub subject: Option<String>,
    pub asked: Vec<Asked>,
    pub answer: Result<Vec<u8>, String>,
}

/// An actor: an instance of an app's exported `Actor` class, one per name, as a Durable Object is one per id.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ActorKey {
    pub app: String,
    pub class: String,
    pub name: String,
}

/// What a task's answer goes back as: structured-clone bytes, or JSON text for a caller outside the runtime.
pub type Reply = oneshot::Sender<Result<Vec<u8>, String>>;

/// A call of a query or mutation, or a message to an actor, before and while it runs.
pub struct Invocation {
    pub app: String,
    pub what: What,
    /// Structured-clone bytes, or JSON text where `json`.
    pub args: Vec<u8>,
    /// Who it's for: a person, a sharing link, or none for housekeeping.
    pub subject: Option<String>,
    /// Who made the call, as JSON (`one.d.ts`'s `Caller`), for `ctx.caller`.
    pub caller: Option<String>,
    /// Whether its arguments come and its answer goes as JSON text.
    pub json: bool,
    pub reply: Option<Reply>,
    /// Wait-graph edge to release as soon as this actor message answers.
    pub guard: Option<Arc<WaitGuard>>,
}

pub enum What {
    Call { function: String },
    Message { actor: ActorKey, method: String },
}

impl Invocation {
    /// From a caller outside the runtime: JSON arguments, and its answer as JSON text.
    pub fn json(app: &str, what: What, args: &serde_json::Value, subject: Option<&str>, reply: Reply) -> Self {
        Self {
            app: app.into(),
            what,
            args: args.to_string().into_bytes(),
            subject: subject.map(Into::into),
            caller: None,
            json: true,
            reply: Some(reply),
            guard: None,
        }
    }

    fn name(&self) -> String {
        match &self.what {
            What::Call { function } => function.clone(),
            What::Message { actor, method } => format!("{}.{method}", actor.class),
        }
    }
}

/// A message a task sends to an actor, for the node to take to the actor's thread.
pub struct Outgoing {
    pub to: ActorKey,
    pub method: String,
    pub args: Vec<u8>,
    /// Whose call the sender is handling, and who made it: the message runs for them, as a call does.
    pub subject: Option<String>,
    pub caller: Option<String>,
    pub answer: Reply,
    pub guard: Option<Arc<WaitGuard>>,
}

/// Where an untrusted app's bindings go: to the host, over its pipe (or a test double), carrying the calling app.
pub trait Forward {
    fn call(
        &self,
        app: String,
        name: String,
        args: serde_json::Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Got>>>;
}

/// A started task.
pub struct Running {
    pub app: App,
    pub app_name: String,
    /// Who made the call, as JSON (`one.d.ts`'s `Caller`).
    pub caller: Option<String>,
    pub code: Code,
    pub actor: Option<ActorKey>,
    pub log: CallLog,
    pub replay: Option<Rc<dyn bindings::Answers>>,
    pub calls: u32,
    pub returned: u32,
    /// Codecs opened for encrypted databases during this call, dropped when it ends.
    pub codecs: HashMap<crate::actor::ActorId, crate::database::bucket::Codec>,
}

/// What the ops share with the engine, in the isolate's `OpState`.
pub struct Host {
    pub sched: Scheduler,
    pub tasks: HashMap<Task, Running>,
    pub aborts: HashMap<Binding, Rc<bindings::Abort>>,
    /// What each binding in flight was asked for, and by which task: the task, its call's number, name and arguments.
    pub asked: HashMap<Binding, (Task, u32, String, serde_json::Value)>,
    /// Bindings' work just asked for, for the engine to run.
    pub inflight: Vec<futures::future::LocalBoxFuture<'static, (Binding, Got)>>,
    /// Tasks whose promise settled, with what they returned or threw.
    pub settled: Vec<(Task, Result<Vec<u8>, String>)>,
    /// Calls that answered before their tasks end (`ctx.waitUntil`), with what they answered.
    pub replied: Vec<(Task, Result<Vec<u8>, String>)>,
    pub outgoing: Vec<Outgoing>,
    pub apps: HashMap<String, App>,
    /// Declared permissions per app: `None` (or absent) = trusted/unlimited; `Some(perms)` = untrusted.
    pub permissions: HashMap<App, Option<Vec<String>>>,
    pub table: Arc<Table>,
    pub actor_waits: Arc<ActorWaits>,
    pub blobs: Blobs,
    pub client: reqwest::Client,
    /// The database Actors this server holds (`src/actor`).
    pub actors: Option<Arc<crate::actor::ActorHost>>,
    pub forward: Option<Rc<dyn Forward>>,
    /// Each loaded version's app, files and entry, to load it again in a new isolate or a worker's.
    pub files: HashMap<Code, Loaded>,
    /// Each app's database: whose it is and its migrations, from its manifest.
    pub databases: HashMap<String, bindings::DatabaseOf>,
    /// The one database this thread has a transaction open in, and the task whose turn opened it: it commits as that
    /// turn ends (`commit_open`).
    pub open: Option<(Task, crate::actor::ActorId)>,
    /// Turns whose writes the bucket refused, for the engine to fail their tasks.
    pub unkept: Vec<(Task, String)>,
    /// What the server gives that the runtime doesn't: `env.APPS`, `env.BLOBS`, a Vault item's `env.FETCH` and more.
    pub platform: Option<Arc<dyn bindings::Platform>>,
    /// What `env.RUNTIME` sees of the calls.
    pub observe: Option<Arc<bindings::runtime::Observe>>,
    /// What answers every task's bindings in place of the host, where something does (the model checker).
    pub answers: Option<Rc<dyn bindings::Answers>>,
}

/// A version's app, files by path, and entry.
pub type Loaded = (String, Arc<BTreeMap<String, Vec<u8>>>, String);

pub type Shared = Rc<RefCell<Host>>;

deno_core::extension!(
    one_runtime,
    deps = [deno_web, deno_crypto],
    ops = [
        bindings::op_binding,
        bindings::op_actor,
        bindings::op_blob_read,
        bindings::op_blob_size,
        bindings::op_blob_make,
        bindings::op_time,
        bindings::op_random,
        bindings::op_random_bytes,
        bindings::op_settled,
        bindings::op_replied,
        bindings::op_sql,
        bindings::op_alarm,
        bindings::runtime::op_console,
        bindings::op_environment,
        crate::pool::op_worker_post,
        crate::pool::op_worker_cancel,
    ],
    esm_entry_point = "ext:one_runtime/runtime.js",
    esm = [dir "js", "runtime.js"],
);

struct Fns {
    start: v8::Global<v8::Function>,
    resume: v8::Global<v8::Function>,
    next_op: v8::Global<v8::Function>,
    settle_op: v8::Global<v8::Function>,
    forget: v8::Global<v8::Function>,
    construct: v8::Global<v8::Function>,
    evict: v8::Global<v8::Function>,
    code: v8::Global<v8::Function>,
    describe: v8::Global<v8::Function>,
    network: v8::Global<v8::Function>,
    drop: v8::Global<v8::Function>,
    worker_begin: v8::Global<v8::Function>,
    worker_end: v8::Global<v8::Function>,
    worker_deliver: v8::Global<v8::Function>,
    worker_take: v8::Global<v8::Function>,
    encode: v8::Global<v8::Function>,
    decode: v8::Global<v8::Function>,
}

#[derive(Clone)]
pub struct Options {
    /// How long a task's JavaScript may run without an `await` before it's cut off.
    pub cut_off: Duration,
    /// The most an isolate's heap may hold; reaching it makes the isolate again.
    pub heap: usize,
    /// Whether each call is kept with what it was handed, to replay it.
    pub record: bool,
    pub table: Arc<Table>,
    pub actor_waits: Arc<ActorWaits>,
    /// Where heavy pure work goes, off the scheduler threads.
    pub pool: Option<Arc<crate::pool::Pool>>,
    pub tasks: Arc<AtomicU64>,
    /// The database Actors this server holds (`src/actor`).
    pub actors: Option<Arc<crate::actor::ActorHost>>,
    pub snapshot: Option<&'static [u8]>,
    pub platform: Option<Arc<dyn bindings::Platform>>,
    /// The network's public address, as `env.NETWORK.address`.
    pub address: Option<String>,
    /// The device this runtime is on, if it's a device's: `{name, os, sealingKey, folder}`, which `env.DEVICE` and
    /// `env.FILES.folder` say, and which the device's own bindings need.
    pub device: Option<serde_json::Value>,
    /// This server's key, as `env.NETWORK.self`.
    pub key: Option<String>,
    /// Where each app's folder on this server is (`env.PROGRAM.folder`), by its name.
    pub folder: Option<String>,
    /// What `env.RUNTIME` sees of the calls.
    pub observe: Option<Arc<bindings::runtime::Observe>>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            cut_off: Duration::from_millis(50),
            heap: 512 << 20,
            record: false,
            table: Arc::default(),
            actor_waits: Arc::default(),
            pool: None,
            tasks: Arc::new(1.into()),
            actors: None,
            snapshot: None,
            platform: None,
            address: None,
            device: None,
            key: None,
            folder: None,
            observe: None,
        }
    }
}

/// The isolate reached its heap limit: it's to be made again (`Engine::restart`).
#[derive(Debug)]
pub struct OutOfMemory;

impl std::fmt::Display for OutOfMemory {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("the isolate reached its heap limit")
    }
}

impl std::error::Error for OutOfMemory {}

pub struct Engine {
    // Dropped in this order: V8's handles before their isolate.
    fns: Fns,
    pub modules: Modules,
    pub js: JsRuntime,
    pub host: Shared,
    pub log: Vec<CallLog>,
    /// Messages tasks sent to actors, for the node to deliver.
    pub outgoing: Vec<Outgoing>,
    /// Bindings' work, each future ending with its answer.
    inflight: futures::stream::FuturesUnordered<futures::future::LocalBoxFuture<'static, (Binding, Got)>>,
    invocations: HashMap<Task, Invocation>,
    results: HashMap<Task, Result<Vec<u8>, String>>,
    /// What a call answered before its task ended (`ctx.waitUntil`), for the task's log.
    replies: HashMap<Task, Result<Vec<u8>, String>>,
    actors: HashMap<ActorKey, ActorId>,
    actor_keys: HashMap<ActorId, ActorKey>,
    /// What the next started task is handed back, replaying it.
    replaying: Option<Rc<dyn bindings::Answers>>,
    options: Options,
    oom: Arc<AtomicBool>,
    watchdog: Watchdog,
    /// Whether the event loop had none of its own work left at the last turn: no op under way, as WebCrypto's.
    quiet: bool,
}

/// The runtime's own JavaScript, included where this crate is compiled.
const RUNTIME_JS: &str = include_str!("../js/runtime.js");
const CODEMODE_JS: &str = include_str!("../js/codemode.js");

mod sources {
    include!(concat!(env!("OUT_DIR"), "/sources.rs"));
}

/// An extension with its JavaScript from the binary, where deno_core would read it from the folder it was built in.
pub fn embedded(mut ext: deno_core::Extension) -> deno_core::Extension {
    let embed = |files: &mut std::borrow::Cow<'static, [deno_core::ExtensionFileSource]>| {
        let fixed: Vec<_> = files
            .iter()
            .map(|f| match &f.code {
                #[allow(deprecated)]
                deno_core::ExtensionFileSourceCode::LoadedFromFsDuringSnapshot(path) => {
                    let ours = |file: &str, code| (path.strip_prefix(concat!(env!("CARGO_MANIFEST_DIR"), "/js/")) == Some(file)).then_some(code);
                    let found = sources::SOURCES.iter().find(|(p, _)| p == path).map(|(_, code)| *code);
                    match found.or(ours("runtime.js", RUNTIME_JS)).or(ours("codemode.js", CODEMODE_JS)) {
                        Some(code) => deno_core::ExtensionFileSource::new_computed(f.specifier, Arc::from(code)),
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
        embedded(deno_web::deno_web::init(
            Arc::new(deno_web::BlobStore::default()),
            None,
            Default::default(),
            Default::default(),
        )),
        embedded(deno_crypto::deno_crypto::init(None)),
        embedded(one_runtime::init()),
    ]
}

/// A V8 startup snapshot of the runtime with its globals made, for a device to make once and start from.
/// It's made on a thread of its own, outside any async runtime, as deno_core starts one for it.
pub fn snapshot() -> anyhow::Result<Vec<u8>> {
    std::thread::spawn(make_snapshot).join().map_err(|_| anyhow::anyhow!("making the snapshot panicked"))?
}

/// V8's flags, set once before its first isolate, snapshots too (which only load with the flags they were made with).
/// It only implies `--wasm-jitless` where it knows there's no JIT (tvOS), and without it `WebAssembly` isn't there on a
/// phone.
fn v8_flags() {
    #[cfg(target_os = "ios")]
    {
        static FLAGS: std::sync::Once = std::sync::Once::new();
        FLAGS.call_once(|| {
            deno_core::v8_set_flags(vec![String::new(), "--wasm-jitless".into()]);
        });
    }
}

fn make_snapshot() -> anyhow::Result<Vec<u8>> {
    v8_flags();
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

fn isolate(options: &Options, host: &Shared, oom: &Arc<AtomicBool>) -> anyhow::Result<(JsRuntime, Fns, Watchdog)> {
    v8_flags();
    let mut js = JsRuntime::new(RuntimeOptions {
        extensions: extensions(),
        startup_snapshot: options.snapshot,
        create_params: Some(v8::CreateParams::default().heap_limits(0, options.heap)),
        ..Default::default()
    });
    js.v8_isolate().set_host_initialize_import_meta_object_callback(crate::modules::import_meta);
    js.op_state().borrow_mut().put::<Shared>(host.clone());
    if let Some(pool) = &options.pool {
        js.op_state().borrow_mut().put::<Arc<crate::pool::Pool>>(pool.clone());
    }
    // Near its limit, the JavaScript running stops and the isolate is made again; the headroom lets it stop cleanly.
    let (handle, flag) = (js.v8_isolate().thread_safe_handle(), oom.clone());
    js.add_near_heap_limit_callback(move |current, _| {
        flag.store(true, Ordering::Release);
        handle.terminate_execution();
        current + (64 << 20)
    });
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
            start: get("start")?,
            resume: get("resume")?,
            next_op: get("nextOp")?,
            settle_op: get("settleOp")?,
            forget: get("forget")?,
            construct: get("construct")?,
            evict: get("evict")?,
            code: get("code")?,
            describe: get("describe")?,
            network: get("network")?,
            drop: get("drop")?,
            worker_begin: get("workerBegin")?,
            worker_end: get("workerEnd")?,
            worker_deliver: get("workerDeliver")?,
            worker_take: get("workerTake")?,
            encode: get("encode")?,
            decode: get("decode")?,
        }
    };
    {
        let said = serde_json::json!({ "address": options.address, "device": options.device, "key": options.key, "folder": options.folder }).to_string();
        deno_core::scope!(scope, &mut js);
        let f = v8::Local::new(scope, &fns.network);
        let recv = v8::undefined(scope).into();
        let a = v8::String::new(scope, &said).unwrap().into();
        f.call(scope, recv, &[a]);
    }
    let watchdog = Watchdog::start(js.v8_isolate().thread_safe_handle(), options.cut_off);
    js.op_state().borrow_mut().put(watchdog.host());
    Ok((js, fns, watchdog))
}

fn why(why: &Why) -> &'static str {
    match why {
        Why::Killed => "killed",
        Why::RanOver => "ran past its time without an await, and was stopped",
        Why::OutOfMemory => "its isolate reached its heap limit",
        Why::Stopped => "stopped with another call that was stopped as it ran",
        Why::Updated => "stopped as its app was updated, which makes its database's instance again",
    }
}

/// A task's id or an actor's, well under 2^53.
fn number<'s>(scope: &mut v8::PinScope<'s, '_>, n: u64) -> v8::Local<'s, v8::Value> {
    v8::Number::new(scope, n as f64).into()
}

impl Engine {
    pub fn new(options: Options) -> anyhow::Result<Self> {
        let host = Rc::new(RefCell::new(Host {
            sched: Scheduler::default(),
            tasks: HashMap::new(),
            aborts: HashMap::new(),
            asked: HashMap::new(),
            inflight: vec![],
            settled: vec![],
            replied: vec![],
            outgoing: vec![],
            apps: HashMap::new(),
            permissions: HashMap::new(),
            table: options.table.clone(),
            actor_waits: options.actor_waits.clone(),
            blobs: Blobs::default(),
            client: reqwest::Client::new(),
            actors: options.actors.clone(),
            forward: None,
            files: HashMap::new(),
            databases: HashMap::new(),
            open: None,
            unkept: vec![],
            platform: options.platform.clone(),
            observe: options.observe.clone(),
            answers: None,
        }));
        let oom = Arc::new(AtomicBool::new(false));
        let (js, fns, watchdog) = isolate(&options, &host, &oom)?;
        Ok(Self {
            fns,
            modules: Modules::default(),
            js,
            host,
            log: vec![],
            outgoing: vec![],
            inflight: Default::default(),
            invocations: HashMap::new(),
            results: HashMap::new(),
            replies: HashMap::new(),
            actors: HashMap::new(),
            actor_keys: HashMap::new(),
            replaying: None,
            options,
            oom,
            watchdog,
            quiet: true,
        })
    }

    /// Makes the isolate again after it reached its heap limit: every task running in it fails, every actor's
    /// instance is gone (made again at its next message), and each app's newest code is loaded in the new one. Tasks
    /// that hadn't started run there.
    pub fn restart(self) -> anyhow::Result<Self> {
        let Engine {
            fns,
            modules,
            js,
            host,
            log,
            outgoing,
            inflight,
            invocations,
            results,
            replies,
            actors,
            actor_keys,
            options,
            oom,
            watchdog,
            ..
        } = self;
        drop((fns, modules, watchdog));
        drop(js);
        oom.store(false, Ordering::Release);
        let (js, fns, watchdog) = isolate(&options, &host, &oom)?;
        // Its code ids go on from the old isolate's, which the scheduler still names until each app's loads again.
        let next = host.borrow().sched.current.values().copied().max().unwrap_or(0);
        let mut e = Engine {
            fns,
            modules: Modules::after(next),
            js,
            host,
            log,
            outgoing,
            inflight,
            invocations,
            results,
            replies,
            actors,
            actor_keys,
            replaying: None,
            options,
            oom,
            watchdog,
            quiet: true,
        };
        let files = std::mem::take(&mut e.host.borrow_mut().files);
        e.host.borrow_mut().settled.clear();
        e.host.borrow_mut().replied.clear();
        e.host.borrow_mut().outgoing.clear();
        e.results.clear();
        let actions = e.host.borrow_mut().sched.step(Event::Restart);
        e.apply_dead(actions);
        let current: Vec<(App, Code)> = e.host.borrow().sched.current.iter().map(|(&a, &c)| (a, c)).collect();
        for (app, code) in current {
            let Some((name, f, entry)) = files.get(&code).cloned() else { continue };
            e.load_shared(&name, f, &entry)?;
            let _ = app;
        }
        Ok(e)
    }

    /// The actions of a restart, done without the isolate they were for.
    fn apply_dead(&mut self, actions: Vec<Action>) {
        for a in actions {
            match a {
                Action::Abort { binding } => {
                    if let Some(abort) = self.host.borrow_mut().aborts.remove(&binding) {
                        abort.abort();
                    }
                }
                Action::Answer { task, killed } => self.answer(task, killed),
                _ => {}
            }
        }
    }

    /// An app's id here, made on first use.
    pub fn app(&mut self, name: &str) -> App {
        let mut host = self.host.borrow_mut();
        let next = host.apps.len() as App + 1;
        *host.apps.entry(name.to_string()).or_insert(next)
    }

    /// Sets an app's declared permissions (`Some(perms)` for untrusted apps; `None` for trusted/unlimited apps).
    pub fn set_permissions(&mut self, name: &str, permissions: Option<Vec<String>>) {
        let app = self.app(name);
        self.host.borrow_mut().permissions.insert(app, permissions);
    }

    /// Loads a version of an app its publisher signed, its files from `store`.
    pub fn load_signed(
        &mut self,
        store: &crate::code::Store,
        signed: &crate::code::Signed,
        trusted: &[ed25519_dalek::VerifyingKey],
    ) -> anyhow::Result<Code> {
        let manifest = signed.verify(trusted)?;
        let files = store.files(manifest)?;
        self.load(&manifest.app, &files, &manifest.entry)
    }

    /// Loads a version of an app, its files by path: calls start on it from now, those running finish on the code
    /// they started on, and actors move to it at their next message.
    pub fn load(&mut self, app: &str, files: &BTreeMap<String, Vec<u8>>, entry: &str) -> anyhow::Result<Code> {
        self.load_shared(app, Arc::new(files.clone()), entry)
    }

    pub fn load_shared(
        &mut self,
        name: &str,
        files: Arc<BTreeMap<String, Vec<u8>>>,
        entry: &str,
    ) -> anyhow::Result<Code> {
        let app = self.app(name);
        let code = {
            deno_core::scope!(scope, &mut self.js);
            self.modules.load(scope, &files, entry)?
        };
        self.check_heap()?;
        if self.modules.fresh(code) {
            let ns = self.modules.namespace(code);
            self.js_call(|scope, fns| {
                let id = v8::Integer::new_from_unsigned(scope, code).into();
                let ns = v8::Local::new(scope, ns).into();
                let app = v8::String::new(scope, name).unwrap().into();
                (fns.code.clone(), vec![id, ns, app])
            })?;
            self.host.borrow_mut().files.insert(code, (name.to_string(), files, entry.to_string()));
            let described: serde_json::Value = serde_json::from_str(&self.describe(code)?)?;
            self.host
                .borrow_mut()
                .databases
                .insert(name.to_string(), bindings::DatabaseOf::of(&described["app"]).map_err(anyhow::Error::msg)?);
        }
        let actions = self.host.borrow_mut().sched.step(Event::Load { app, code });
        self.apply(actions)?;
        Ok(code)
    }

    /// A loaded version's manifest, tools and triggers, as JSON (`describe` in `js/runtime.js`).
    pub fn describe(&mut self, code: Code) -> anyhow::Result<String> {
        let describe = self.fns.describe.clone();
        let v = self.js_call(|scope, _| (describe, vec![v8::Integer::new_from_unsigned(scope, code).into()]))?;
        deno_core::scope!(scope, &mut self.js);
        Ok(v8::Local::new(scope, v).to_rust_string_lossy(scope))
    }

    /// A new task's id, unique across the node.
    pub fn task(&self) -> Task {
        self.options.tasks.fetch_add(1, Ordering::Relaxed)
    }

    /// Queues a call or a message to an actor.
    pub fn submit(&mut self, task: Task, inv: Invocation) {
        let app = self.app(&inv.app);
        let event = match &inv.what {
            What::Call { .. } => Event::Call { task, app },
            What::Message { actor, .. } => {
                let next = self.actors.len() as ActorId + 1;
                let id = *self.actors.entry(actor.clone()).or_insert(next);
                self.actor_keys.insert(id, actor.clone());
                Event::Message { task, actor: id, app }
            }
        };
        if let Some(observe) = &self.options.observe {
            let subject = match &inv.what {
                What::Call { .. } => inv.subject.as_deref(),
                What::Message { actor, .. } => Some(actor.name.as_str()),
            };
            observe.queued(task, &inv.app, subject, &inv.name());
        }
        self.invocations.insert(task, inv);
        let actions = self.host.borrow_mut().sched.step(event);
        debug_assert!(actions.is_empty());
    }

    /// Calls a query or mutation with JSON arguments, for a caller outside the runtime: its answer as JSON text.
    pub fn call(
        &mut self,
        app: &str,
        function: &str,
        args: &serde_json::Value,
        subject: Option<&str>,
    ) -> (Task, oneshot::Receiver<Result<Vec<u8>, String>>) {
        let task = self.task();
        let (reply, wait) = oneshot::channel();
        self.submit(task, Invocation::json(app, What::Call { function: function.into() }, args, subject, reply));
        (task, wait)
    }

    /// Sends a message to an actor's method with JSON arguments (an array): its answer as JSON text.
    pub fn message(
        &mut self,
        actor: ActorKey,
        method: &str,
        args: &serde_json::Value,
    ) -> (Task, oneshot::Receiver<Result<Vec<u8>, String>>) {
        let task = self.task();
        let (reply, wait) = oneshot::channel();
        let app = actor.app.clone();
        self.submit(task, Invocation::json(&app, What::Message { actor, method: method.into() }, args, None, reply));
        (task, wait)
    }

    /// How many tasks it has, queued or running.
    pub fn pending(&self) -> usize {
        self.invocations.len()
    }

    /// Whether nothing is left for it to do of its own: no task queued, no op under way, and no binding's answer in
    /// that its task hasn't heard. What waits is only bindings' work.
    pub fn quiet(&self) -> bool {
        let h = self.host.borrow();
        self.quiet && h.sched.queue.is_empty() && h.inflight.is_empty() && h.settled.is_empty() && self.outgoing.is_empty()
    }

    /// Kills every task and forgets every actor's instance, as a restart does, keeping the code loaded: what the model
    /// checker's next run starts from (`src/bin/explore.rs`).
    pub fn reset(&mut self) -> anyhow::Result<()> {
        let tasks: Vec<Task> = self.invocations.keys().copied().collect();
        for task in tasks {
            self.kill(task)?;
        }
        let actions = self.host.borrow_mut().sched.step(Event::Restart);
        self.apply(actions)?;
        self.log.clear();
        Ok(())
    }

    pub fn kill(&mut self, task: Task) -> anyhow::Result<()> {
        let actions = self.host.borrow_mut().sched.step(Event::Kill { task, why: Why::Killed });
        self.apply(actions)
    }

    /// Structured-clone bytes of a JSON value.
    pub fn encode(&mut self, json: &serde_json::Value) -> anyhow::Result<Vec<u8>> {
        let encode = self.fns.encode.clone();
        let text = json.to_string();
        let value = self.js_call(|scope, _| (encode, vec![v8::String::new(scope, &text).unwrap().into()]))?;
        deno_core::scope!(scope, &mut self.js);
        bytes(v8::Local::new(scope, value))
    }

    /// Structured-clone bytes as JSON text (a BigInt as its digits).
    pub fn decode(&mut self, bytes: &[u8]) -> anyhow::Result<String> {
        let decode = self.fns.decode.clone();
        let bytes = bytes.to_vec();
        let v = self.js_call(|scope, _| (decode, vec![uint8(scope, bytes)]))?;
        deno_core::scope!(scope, &mut self.js);
        Ok(v8::Local::new(scope, v).to_rust_string_lossy(scope))
    }

    pub fn isolate_handle(&mut self) -> v8::IsolateHandle {
        self.js.v8_isolate().thread_safe_handle()
    }

    pub fn cancel_terminate(&mut self) {
        self.js.v8_isolate().cancel_terminate_execution();
    }

    /// Loads a Web `Worker` module script in a worker isolate, capturing the `onmessage` / `addEventListener` handlers
    /// it registers at top level.
    pub fn load_worker(
        &mut self,
        name: &str,
        files: Arc<BTreeMap<String, Vec<u8>>>,
        entry: &str,
    ) -> anyhow::Result<Code> {
        let app = self.app(name);
        let begin = self.fns.worker_begin.clone();
        self.js_call(|_, _| (begin, vec![]))?;
        let code = {
            deno_core::scope!(scope, &mut self.js);
            self.modules.load(scope, &files, entry)?
        };
        self.check_heap()?;
        if self.modules.fresh(code) {
            let end = self.fns.worker_end.clone();
            self.js_call(|scope, _| (end, vec![v8::Integer::new_from_unsigned(scope, code).into()]))?;
            self.host.borrow_mut().files.insert(code, (name.to_string(), files, entry.to_string()));
        }
        let actions = self.host.borrow_mut().sched.step(Event::Load { app, code });
        self.apply(actions)?;
        Ok(code)
    }

    /// Delivers a `postMessage` payload to a loaded Web `Worker` script and returns its `postMessage` reply bytes.
    pub fn worker_deliver(&mut self, code: Code, data: Vec<u8>) -> anyhow::Result<Vec<u8>> {
        let deliver = self.fns.worker_deliver.clone();
        self.js_call(|scope, _| {
            (deliver, vec![v8::Integer::new_from_unsigned(scope, code).into(), uint8(scope, data)])
        })?;
        let take = self.fns.worker_take.clone();
        let v = self.js_call(|_, _| (take, vec![]))?;
        deno_core::scope!(scope, &mut self.js);
        bytes(v8::Local::new(scope, v))
    }

    fn check_heap(&self) -> anyhow::Result<()> {
        if self.oom.load(Ordering::Acquire) {
            return Err(OutOfMemory.into());
        }
        Ok(())
    }

    /// Calls one of the runtime's functions, with the watchdog on.
    fn js_call(
        &mut self,
        args: impl for<'s, 'i> FnOnce(
            &mut v8::PinScope<'s, 'i>,
            &Fns,
        ) -> (v8::Global<v8::Function>, Vec<v8::Local<'s, v8::Value>>),
    ) -> anyhow::Result<v8::Global<v8::Value>> {
        match self.js_call_cut(args)? {
            Some(v) => Ok(v),
            None => anyhow::bail!("cut off"),
        }
    }

    /// `None` if it was cut off.
    fn js_call_cut(
        &mut self,
        args: impl for<'s, 'i> FnOnce(
            &mut v8::PinScope<'s, 'i>,
            &Fns,
        ) -> (v8::Global<v8::Function>, Vec<v8::Local<'s, v8::Value>>),
    ) -> anyhow::Result<Option<v8::Global<v8::Value>>> {
        let result = {
            let fns = &self.fns;
            let watchdog = &self.watchdog;
            deno_core::scope!(scope, &mut self.js);
            let (f, argv) = args(scope, fns);
            v8::tc_scope!(let tc, scope);
            let f = v8::Local::new(tc, f);
            let recv = v8::undefined(tc).into();
            watchdog.enter();
            let result = f.call(tc, recv, &argv);
            // What it queued runs now, under the same watchdog: so JavaScript cut off takes only its own task's
            // continuations with it (`checks/assumptions`).
            if result.is_some() {
                tc.perform_microtask_checkpoint();
            }
            watchdog.leave();
            if watchdog.fired() || self.oom.load(Ordering::Acquire) {
                tc.cancel_terminate_execution();
                None
            } else {
                match result {
                    Some(v) => Some(Ok(v8::Global::new(tc, v))),
                    None => Some(Err(tc.exception().map(|e| e.to_rust_string_lossy(tc)).unwrap_or_default())),
                }
            }
        };
        self.check_heap()?;
        match result {
            None => Ok(None),
            Some(Ok(v)) => Ok(Some(v)),
            Some(Err(e)) => anyhow::bail!("{e}"),
        }
    }

    fn apply(&mut self, actions: Vec<Action>) -> anyhow::Result<()> {
        for action in actions {
            match action {
                Action::Construct { actor, code } => {
                    let key = self.actor_keys[&actor].clone();
                    let construct = self.fns.construct.clone();
                    self.js_call(|scope, _| {
                        let class = v8::String::new(scope, &key.class).unwrap().into();
                        let name = v8::String::new(scope, &key.name).unwrap().into();
                        (
                            construct,
                            vec![number(scope, actor), v8::Integer::new_from_unsigned(scope, code).into(), class, name],
                        )
                    })?;
                }
                Action::Start { task, code } => self.start(task, code)?,
                Action::Abort { binding } => {
                    if let Some(abort) = self.host.borrow_mut().aborts.remove(&binding) {
                        abort.abort();
                    }
                }
                Action::Answer { task, killed } => self.answer(task, killed),
                Action::Evict { actor } => {
                    let evict = self.fns.evict.clone();
                    self.js_call(|scope, _| (evict, vec![number(scope, actor)]))?;
                }
                Action::Drop { code } => {
                    let drop = self.fns.drop.clone();
                    self.js_call(|scope, _| (drop, vec![v8::Integer::new_from_unsigned(scope, code).into()]))?;
                    self.modules.drop(code);
                    self.host.borrow_mut().files.remove(&code);
                }
                // Done by the bindings' ops, where they're asked.
                Action::Wait { .. } | Action::Refuse { .. } | Action::Resume { .. } => {}
            }
        }
        Ok(())
    }

    fn start(&mut self, task: Task, code: Code) -> anyhow::Result<()> {
        let inv = self.invocations.get(&task).expect("a started task was submitted");
        let (app_name, name, args, subject, caller, json) =
            (inv.app.clone(), inv.name(), inv.args.clone(), inv.subject.clone(), inv.caller.clone(), inv.json);
        let (kind, actor, actor_key, member) = match &inv.what {
            What::Call { function } => (0, 0, None, function.clone()),
            What::Message { actor, method } => (1, self.actors[actor], Some(actor.clone()), method.clone()),
        };
        let app = self.host.borrow().sched.tasks[&task].app;
        let args = if json { self.encode(&serde_json::from_slice(&args).unwrap_or_default())? } else { args };
        if let Some(observe) = self.options.observe.clone() {
            observe.started(task, || self.decode(&args).unwrap_or_default());
        }
        let log = CallLog {
            task,
            code: self.modules.hash(code),
            function: name,
            args: args.clone(),
            subject: subject.clone(),
            asked: vec![],
            answer: Ok(vec![]),
        };
        let replay = self.replaying.take().or_else(|| self.host.borrow().answers.clone());
        self.host.borrow_mut().tasks.insert(
            task,
            Running {
                app,
                app_name,
                caller: caller.clone(),
                code,
                actor: actor_key,
                log,
                replay,
                calls: 0,
                returned: 0,
                codecs: HashMap::new(),
            },
        );
        let start = self.fns.start.clone();
        let r = self.js_call_cut(|scope, _| {
            let member = v8::String::new(scope, &member).unwrap().into();
            let subject = match &subject {
                Some(s) => v8::String::new(scope, s).unwrap().into(),
                None => v8::null(scope).into(),
            };
            let args = uint8(scope, args);
            let caller = match &caller {
                Some(c) => v8::String::new(scope, c).unwrap().into(),
                None => v8::null(scope).into(),
            };
            (
                start,
                vec![
                    number(scope, task),
                    v8::Integer::new_from_unsigned(scope, code).into(),
                    v8::Integer::new(scope, kind).into(),
                    number(scope, actor),
                    member,
                    args,
                    subject,
                    caller,
                ],
            )
        });
        self.ended(matches!(r, Ok(None)), Some(task))?;
        match r {
            Ok(_) => Ok(()),
            Err(e) if e.is::<OutOfMemory>() => Err(e),
            Err(e) => {
                self.host.borrow_mut().settled.push((task, Err(e.to_string())));
                Ok(())
            }
        }
    }

    /// A turn of JavaScript the engine ran ended, `cut` off by the watchdog or not. The tasks a cut stops are the one
    /// whose turn it was (`owner`; none for the event loop's) and the one whose code was running, and what either wrote
    /// this turn is rolled back (what's open, where neither is known). No other task's code was queued in the turn, so
    /// none other loses any (`settle_ops`).
    fn ended(&mut self, cut: bool, owner: Option<Task>) -> anyhow::Result<()> {
        if !cut {
            self.end_turn(&[]);
            return Ok(());
        }
        let mut stopped: Vec<Task> = owner.into_iter().chain(self.blame()).collect();
        stopped.dedup();
        let open = self.host.borrow().open.as_ref().map(|(task, _)| *task);
        self.end_turn(if stopped.is_empty() { open.as_slice() } else { &stopped });
        for task in stopped {
            self.ran_over(task)?;
        }
        Ok(())
    }

    /// The turn that has a transaction open ended: what it wrote to its database commits together, or none of it where
    /// it's a turn cut off (`cut`). A turn that threw keeps what it wrote, as a Durable Object's does: what has to go
    /// together goes in `transactionSync`. A commit the bucket refused fails the task.
    fn end_turn(&mut self, cut: &[Task]) {
        let open = self.host.borrow().open.as_ref().map(|(task, _)| *task);
        if open.is_some_and(|open| cut.contains(&open)) {
            let (_, id) = self.host.borrow_mut().open.take().expect("a transaction is open");
            self.host.borrow().actors.clone().expect("a database was opened").rollback(&id);
        } else {
            commit_open(&self.host);
        }
        let unkept = std::mem::take(&mut self.host.borrow_mut().unkept);
        for (task, e) in unkept {
            let why = format!("{{\"name\":\"Error\",\"message\":\"Couldn't keep what it wrote: {}\"}}", e.replace('"', "'"));
            let mut h = self.host.borrow_mut();
            match h.settled.iter_mut().find(|(t, _)| *t == task) {
                Some(settled) => settled.1 = Err(why),
                None => {
                    drop(h);
                    eprintln!("runtime: {task}: {why}");
                    let actions = self.host.borrow_mut().sched.step(Event::Kill { task, why: Why::Killed });
                    let _ = self.apply(actions);
                }
            }
        }
    }

    fn ran_over(&mut self, task: Task) -> anyhow::Result<()> {
        if let Some(inv) = self.invocations.get(&task) {
            eprintln!("runtime: {} {} {} after {:?}", inv.app, inv.name(), why(&Why::RanOver), self.options.cut_off);
        }
        let actions = self.host.borrow_mut().sched.step(Event::Kill { task, why: Why::RanOver });
        self.apply(actions)
    }

    /// A task's answer goes to its caller, and what it held in the host goes.
    fn answer(&mut self, task: Task, killed: Option<Why>) {
        if killed.is_some() {
            let forget = self.fns.forget.clone();
            let _ = self.js_call(|scope, _| (forget, vec![number(scope, task)]));
            self.host.borrow_mut().asked.retain(|_, (t, ..)| *t != task);
        }
        let result = match &killed {
            Some(w) => Err(why(w).to_string()),
            None => self.results.remove(&task).unwrap_or_else(|| Err("no answer".into())),
        };
        // A call that answered before its task ended keeps that answer.
        let result = self.replies.remove(&task).unwrap_or(result);
        let running = {
            let mut h = self.host.borrow_mut();
            h.blobs.drop_task(task);
            h.tasks.remove(&task)
        };
        if let Some(mut running) = running
            && (self.options.record || running.replay.is_some())
        {
            running.log.answer = result.clone();
            self.log.push(running.log);
        }
        if let Some(observe) = self.options.observe.clone() {
            observe.ended(task, || result.clone().and_then(|b| self.decode(&b).map_err(|e| e.to_string())));
        }
        let Some(inv) = self.invocations.remove(&task) else { return };
        self.deliver(inv, result);
    }

    /// A task's answer goes to whoever called it.
    fn deliver(&mut self, inv: Invocation, result: Result<Vec<u8>, String>) {
        if let Some(guard) = inv.guard {
            guard.release();
        }
        let Some(reply) = inv.reply else { return };
        let result = match result {
            Ok(b) if inv.json => self.decode(&b).map(String::into_bytes).map_err(|e| e.to_string()),
            r => r,
        };
        let _ = reply.send(result);
    }

    /// Starts what's ready and runs the event loop once: whether any task is left.
    pub fn turn(&mut self, cx: &mut Context, budget: usize) -> anyhow::Result<bool> {
        for _ in 0..budget {
            let actions = self.host.borrow_mut().sched.step(Event::Next);
            if actions.is_empty() {
                break;
            }
            self.apply(actions)?;
        }
        self.resume_answered(cx, budget)?;
        self.watchdog.enter();
        let polled = self.js.poll_event_loop(cx, PollEventLoopOptions::default());
        self.watchdog.leave();
        self.check_heap()?;
        self.quiet = matches!(polled, Poll::Ready(Ok(())));
        let fired = self.watchdog.fired();
        if fired {
            self.js.v8_isolate().cancel_terminate_execution();
        } else if let Poll::Ready(Err(e)) = polled {
            anyhow::bail!("{e}");
        }
        // No task's JavaScript runs in the event loop but what V8 runs of its own (a FinalizationRegistry's callback,
        // WebAssembly compiled in the background), which ends its turn there.
        self.ended(fired, None)?;
        self.settle_ops()?;
        let replied: Vec<_> = std::mem::take(&mut self.host.borrow_mut().replied);
        for (task, result) in replied {
            self.replies.insert(task, result.clone());
            if let Some(inv) = self.invocations.remove(&task) {
                self.deliver(inv, result);
            }
        }
        let settled: Vec<_> = std::mem::take(&mut self.host.borrow_mut().settled);
        for (task, result) in settled {
            self.results.insert(task, result);
            let actions = self.host.borrow_mut().sched.step(Event::Settled { task });
            if actions.is_empty() {
                self.results.remove(&task);
            }
            self.apply(actions)?;
        }
        self.outgoing.append(&mut self.host.borrow_mut().outgoing);
        let h = self.host.borrow();
        // Bindings asked after `resume_answered` polled them (as an op settled, or as a task started when another
        // settled) aren't polled yet, and their work starts only once it is: nothing would wake the caller for them.
        if !h.inflight.is_empty() {
            cx.waker().wake_by_ref();
        }
        Ok(!h.sched.queue.is_empty() || !h.tasks.is_empty() || !h.inflight.is_empty())
    }

    /// Hands each binding that answered to its task's JavaScript, one at a time, each run to its next `await` under
    /// the watchdog: a task cut off there takes only its own continuations with it.
    fn resume_answered(&mut self, cx: &mut Context, budget: usize) -> anyhow::Result<()> {
        use futures::StreamExt;
        for _ in 0..budget {
            self.inflight.extend(std::mem::take(&mut self.host.borrow_mut().inflight));
            let Poll::Ready(Some((binding, got))) = self.inflight.poll_next_unpin(cx) else { return Ok(()) };
            let (resumed, asked) = {
                let mut h = self.host.borrow_mut();
                h.aborts.remove(&binding);
                (h.sched.step(Event::Answered { binding }), h.asked.remove(&binding))
            };
            let (Some(Action::Resume { task, .. }), Some((_, call, name, args))) = (resumed.first().cloned(), asked)
            else {
                continue;
            };
            if let Some(running) = self.host.borrow_mut().tasks.get_mut(&task) {
                running.returned += 1;
                running.log.asked.push(Asked { call, order: running.returned - 1, name, args, got: got.clone() });
            }
            let resume = self.fns.resume.clone();
            let r = self.js_call_cut(|scope, _| {
                let (kind, value): (i32, v8::Local<v8::Value>) = match got {
                    Got::Value(v) => {
                        (0, deno_core::serde_v8::to_v8(scope, v).unwrap_or_else(|_| v8::undefined(scope).into()))
                    }
                    Got::Bytes(b) => (1, uint8(scope, b)),
                    Got::Time(t) => (0, v8::Number::new(scope, t as f64).into()),
                    Got::Number(n) => (0, v8::Number::new(scope, n).into()),
                    Got::Failed(e) => (2, v8::String::new(scope, &e).unwrap().into()),
                };
                (resume, vec![number(scope, binding), v8::Integer::new(scope, kind).into(), value])
            });
            self.ended(matches!(r, Ok(None)), Some(task))?;
            match r {
                Ok(_) => {}
                Err(e) if e.is::<OutOfMemory>() => return Err(e),
                Err(e) => eprintln!("runtime: resuming {task}: {e}"),
            }
        }
        cx.waker().wake_by_ref();
        Ok(())
    }

    /// Settles each op's promise the event loop handed over a result for (WebCrypto's, a Blob's bytes), one at a time,
    /// its continuations run to their next `await` under the watchdog, as a binding's answer is: one cut off there
    /// stops the task that asked for that op, where the event loop settling them together stopped every task's.
    fn settle_ops(&mut self) -> anyhow::Result<()> {
        loop {
            let next = self.fns.next_op.clone();
            let owner = self.js_call(|_, _| (next, vec![]))?;
            let owner = {
                deno_core::scope!(scope, &mut self.js);
                let owner = v8::Local::new(scope, owner);
                if owner.is_null() {
                    return Ok(());
                }
                owner.number_value(scope).filter(|&n| n >= 0.0).map(|n| n as Task)
            };
            let settle = self.fns.settle_op.clone();
            let r = self.js_call_cut(|_, _| (settle, vec![]));
            self.ended(matches!(r, Ok(None)), owner)?;
            match r {
                Err(e) if e.is::<OutOfMemory>() => return Err(e),
                Err(e) => eprintln!("runtime: settling an op: {e}"),
                Ok(_) => {}
            }
        }
    }

    /// The task whose code was running when the watchdog cut it off, which V8 leaves as the continuation's data;
    /// cleared, so a later cut that ran none of a task's code blames none.
    fn blame(&mut self) -> Option<Task> {
        deno_core::scope!(scope, &mut self.js);
        let data = scope.get_continuation_preserved_embedder_data();
        let undefined = v8::undefined(scope).into();
        scope.set_continuation_preserved_embedder_data(undefined);
        data.is_number().then(|| data.number_value(scope).map(|n| n as Task)).flatten()
    }

    /// Runs until no task is queued or waits, delivering messages to actors here.
    pub async fn settle(&mut self) -> anyhow::Result<()> {
        std::future::poll_fn(|cx| {
            let r = self.turn(cx, 1024);
            for o in std::mem::take(&mut self.outgoing) {
                let task = self.task();
                let what = What::Message { actor: o.to.clone(), method: o.method };
                self.submit(
                    task,
                    Invocation {
                        app: o.to.app,
                        what,
                        args: o.args,
                        subject: o.subject,
                        caller: o.caller,
                        json: false,
                        reply: Some(o.answer),
                        guard: o.guard,
                    },
                );
            }
            match r {
                Err(e) => Poll::Ready(Err(e)),
                Ok(false) if self.host.borrow().sched.queue.is_empty() => Poll::Ready(Ok(())),
                Ok(_) if !self.host.borrow().sched.queue.is_empty() => {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                }
                Ok(_) => Poll::Pending,
            }
        })
        .await
    }

    /// Runs a recorded call again, on the code it ran on, with what it was handed: its log, to compare.
    pub async fn replay(&mut self, log: &CallLog) -> anyhow::Result<CallLog> {
        let code = self.modules.by_hash(&log.code).ok_or_else(|| anyhow::anyhow!("no code {}", log.code))?;
        let app = {
            let h = self.host.borrow();
            h.apps.iter().find(|(_, a)| h.sched.current.get(a) == Some(&code)).map(|(n, _)| n.clone())
        };
        let app = app.ok_or_else(|| anyhow::anyhow!("code {} isn't an app's newest", log.code))?;
        let task = self.task();
        self.replaying = Some(Rc::new(bindings::Replay::new(log.asked.clone())));
        let what = What::Call { function: log.function.clone() };
        self.submit(
            task,
            Invocation {
                app,
                what,
                args: log.args.clone(),
                subject: log.subject.clone(),
                caller: None,
                json: false,
                reply: None,
                guard: None,
            },
        );
        self.settle().await?;
        self.log.pop().filter(|l| l.task == task).ok_or_else(|| anyhow::anyhow!("the replayed call left no log"))
    }

    pub fn heap(&mut self) -> v8::HeapStatistics {
        self.js.v8_isolate().get_heap_statistics()
    }
}

fn uint8<'s>(scope: &mut v8::PinScope<'s, '_>, bytes: Vec<u8>) -> v8::Local<'s, v8::Value> {
    let len = bytes.len();
    let store = v8::ArrayBuffer::new_backing_store_from_vec(bytes).make_shared();
    let buffer = v8::ArrayBuffer::with_backing_store(scope, &store);
    v8::Uint8Array::new(scope, buffer, 0, len).unwrap().into()
}

/// A Uint8Array's bytes.
/// Commits the transaction open on this thread for the turn that opened it, which has ended, as another task runs or
/// the engine takes over again. One the bucket refused is kept in `unkept`, for the engine to fail its task.
pub fn commit_open(host: &Shared) {
    let Some((task, id)) = host.borrow_mut().open.take() else { return };
    let actors = host.borrow().actors.clone().expect("a database was opened");
    if let Err(e) = actors.commit(&id) {
        host.borrow_mut().unkept.push((task, e.to_string()));
    }
}

pub fn bytes(v: v8::Local<v8::Value>) -> anyhow::Result<Vec<u8>> {
    let a: v8::Local<v8::ArrayBufferView> = v.try_into()?;
    let mut out = vec![0; a.byte_length()];
    a.copy_contents(&mut out);
    Ok(out)
}
