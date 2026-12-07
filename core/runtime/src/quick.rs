//! A device's host of an app's functions, in QuickJS (rquickjs), the engine the renderer runs an app's screens in, with
//! the Web APIs AWS's LLRT implements on it and `one.js` (`js/one.js`) over the primitives a device gives (`js/device.js`):
//! `fetch`, `call` (the device's own bindings, `crate::device::Device::given`, and `env.IMAGES`), a timer, bytes, the time and
//! randomness. It gives no `sql`, `alarm` or `actor` of the network's Actors, and nothing of what only a server gives:
//! a function that reaches one fails at its first ask with `ELSEWHERE`, which its caller hands on to where it's placed.
//!
//! One thread runs it all, each app (a version of it) in a runtime of its own, as a thread of the V8 runtime (`node`) runs
//! its isolate. What waits (a request, a command, a timer) is a task on the thread's own tokio runtime, which tells the
//! loop what it got, and the loop settles the promise that asked for it. A call ends once its function has answered.
use crate::bindings::PlatformCall;
use crate::device::Device;
use anyhow::{Context as _, Result};
use bytes::Bytes;
use futures_lite::future::block_on;
use rquickjs::function::This;
use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::module::Declared;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Ctx, Function, Module, Object, Persistent, TypedArray, Value};
use serde_json::{Value as Json, json};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

/// `one.js` and the device's side of it (`device.js`), as modules of the host's own.
const ONE: &str = include_str!("../js/one.js");
const DEVICE: &str = include_str!("../js/device.js");

/// What an app may use of memory and stack: for one that runs away, not a budget.
const MEMORY: usize = 512 << 20;
const STACK: usize = 1 << 20;

/// How long an idle app runtime stays loaded before being dropped to reclaim memory.
const IDLE: std::time::Duration = std::time::Duration::from_secs(60);

/// The bytes an app's code keeps in the host (`blob`, `read`, `size` in `device.js`), by id, until nothing of it runs.
#[derive(Default)]
struct Kept {
    next: u64,
    by_id: HashMap<u64, Bytes>,
}

impl Kept {
    fn put(&mut self, bytes: Bytes) -> u64 {
        self.next += 1;
        self.by_id.insert(self.next, bytes);
        self.next
    }
}

/// What an app's function answers: its value as JSON text, or why it failed (`failure` in `device.js`).
pub type Answer = Result<Json, String>;

enum Command {
    Load { app: String, files: BTreeMap<String, Vec<u8>>, entry: String, done: oneshot::Sender<Result<String>> },
    Loaded { app: String, reply: oneshot::Sender<bool> },
    Call { app: String, export: String, args: Json, subject: Option<String>, caller: Option<Json>, reply: oneshot::Sender<Option<Answer>> },
    /// What a binding an app waited on got: its value, and the bytes it came with.
    Settle { generation: u64, id: u64, got: Result<(Json, Option<Bytes>), String> },
}

/// A device's QuickJS host, started as an app's function is first asked for.
pub struct Quick {
    tx: mpsc::UnboundedSender<Command>,
}

impl Quick {
    /// Starts its thread. `device` answers the device's own bindings, and `said` is what `env.DEVICE` says (`Device::said`).
    pub fn start(device: Arc<Device>) -> Quick {
        let (tx, rx) = mpsc::unbounded_channel();
        let own = tx.clone();
        std::thread::Builder::new()
            .name("quickjs".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
                rt.block_on(run(device, own, rx));
            })
            .expect("a thread starts");
        Quick { tx }
    }

    /// Loads `app`'s version: its manifest, tools and triggers, as JSON (`describe` in `js/one.js`).
    pub async fn load(&self, app: &str, files: BTreeMap<String, Vec<u8>>, entry: &str) -> Result<String> {
        let (done, wait) = oneshot::channel();
        let _ = self.tx.send(Command::Load { app: app.into(), files, entry: entry.into(), done });
        wait.await.context("its thread stopped")?
    }

    /// Returns whether `app` currently has a live runtime loaded.
    pub async fn loaded(&self, app: &str) -> bool {
        let (reply, wait) = oneshot::channel();
        let _ = self.tx.send(Command::Loaded { app: app.into(), reply });
        wait.await.unwrap_or(false)
    }

    /// Runs `export` of `app` as the version last loaded, for `subject`, as `caller` (`one.d.ts`'s `Caller`).
    /// Returns `None` if `app` is not currently loaded (e.g. evicted after being idle).
    pub fn call(
        &self,
        app: &str,
        export: &str,
        args: &Json,
        subject: Option<&str>,
        caller: Option<&Json>,
    ) -> impl Future<Output = Option<Answer>> + use<> {
        let (reply, wait) = oneshot::channel();
        let _ = self.tx.send(Command::Call {
            app: app.into(),
            export: export.into(),
            args: args.clone(),
            subject: subject.map(str::to_owned),
            caller: caller.cloned(),
            reply,
        });
        async move { wait.await.unwrap_or_else(|_| Some(Err("its thread stopped".to_string()))) }
    }
}

/// One loaded version of an app: its runtime, and what it waits on.
struct App {
    /// Its callbacks, which hold its context's values, drop before its runtime.
    asks: Rc<RefCell<HashMap<u64, (Persistent<Function<'static>>, Persistent<Function<'static>>)>>>,
    calls: Rc<RefCell<HashMap<u64, oneshot::Sender<Option<Answer>>>>>,
    blobs: Rc<RefCell<Kept>>,
    last_used: tokio::time::Instant,
    context: AsyncContext,
    runtime: AsyncRuntime,
}

/// The message of what a device doesn't give, as `one.js` says it, for a binding this host has no primitive of.
fn elsewhere(what: &str) -> String {
    json!({ "name": "StatusError", "code": "failed_precondition", "reason": "ELSEWHERE", "message": format!("This device has no {what}: a function that reaches it is placed where it is (its placement).") })
        .to_string()
}

async fn run(device: Arc<Device>, own: mpsc::UnboundedSender<Command>, mut rx: mpsc::UnboundedReceiver<Command>) {
    let mut apps: HashMap<u64, App> = HashMap::new();
    let mut current: HashMap<String, u64> = HashMap::new();
    let mut generations = 0u64;
    let mut sweep = tokio::time::interval(std::time::Duration::from_secs(15));
    sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        let command = tokio::select! {
            command = rx.recv() => match command {
                Some(command) => command,
                None => break,
            },
            _ = sweep.tick(), if !apps.is_empty() => {
                let now = tokio::time::Instant::now();
                let expired: Vec<u64> = apps
                    .iter()
                    .filter(|(g, a)| {
                        a.calls.borrow().is_empty()
                            && a.asks.borrow().is_empty()
                            && (current.values().all(|c| c != *g) || now.saturating_duration_since(a.last_used) >= IDLE)
                    })
                    .map(|(g, _)| *g)
                    .collect();
                for g in expired {
                    apps.remove(&g);
                    current.retain(|_, cur| *cur != g);
                }
                continue;
            }
        };
        match command {
            Command::Load { app, files, entry, done } => {
                generations += 1;
                let loaded = start(&device, &own, generations, &app, files, &entry);
                let _ = done.send(loaded.map(|(loaded, described)| {
                    apps.insert(generations, loaded);
                    if let Some(old) = current.insert(app, generations) {
                        // Drop a replaced version once it has no in-flight calls or pending host asks.
                        if apps.get(&old).is_some_and(|old| old.calls.borrow().is_empty() && old.asks.borrow().is_empty()) {
                            apps.remove(&old);
                        }
                    }
                    described
                }));
            }
            Command::Loaded { app, reply } => {
                let loaded = current.get(&app).is_some_and(|g| apps.contains_key(g));
                let _ = reply.send(loaded);
            }
            Command::Call { app, export, args, subject, caller, reply } => {
                let Some(loaded) = current.get(&app).and_then(|g| apps.get_mut(g)) else {
                    let _ = reply.send(None);
                    continue;
                };
                loaded.last_used = tokio::time::Instant::now();
                static IDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                let id = IDS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                loaded.calls.borrow_mut().insert(id, reply);
                let caller = caller.map(|c| c.to_string()).unwrap_or_default();
                let sent = block_on(loaded.context.with(|ctx| -> Result<()> {
                    let device: Object = ctx.eval("globalThis[Symbol.for('one.device')]").map_err(|e| anyhow::anyhow!("{e}"))?;
                    let call: Function = device.get("call").map_err(|e| anyhow::anyhow!("{e}"))?;
                    call.call::<_, ()>((This(device), id as f64, app, export, args.to_string(), subject, caller)).catch(&ctx).map_err(|e| anyhow::anyhow!("{e}"))
                }));
                if let Err(why) = sent
                    && let Some(reply) = loaded.calls.borrow_mut().remove(&id)
                {
                    let _ = reply.send(Some(Err(json!({ "name": "Error", "message": format!("{why:#}") }).to_string())));
                }
                settle(loaded);
            }
            Command::Settle { generation, id, got } => {
                let Some(loaded) = apps.get_mut(&generation) else { continue };
                let Some((resolve, reject)) = loaded.asks.borrow_mut().remove(&id) else { continue };
                loaded.last_used = tokio::time::Instant::now();
                let told = block_on(loaded.context.with(|ctx| -> rquickjs::Result<()> {
                    match got {
                        Ok((mut value, bytes)) => {
                            if let Some(bytes) = bytes {
                                let blob = loaded.blobs.borrow_mut().put(bytes);
                                if let Some(value) = value.as_object_mut() {
                                    value.insert("blob".into(), json!(blob));
                                } else if value.is_null() {
                                    value = json!({ "blob": blob });
                                }
                            }
                            let text = if value.is_null() { String::new() } else { value.to_string() };
                            resolve.restore(&ctx)?.call::<_, ()>((text,))
                        }
                        Err(why) => reject.restore(&ctx)?.call::<_, ()>((why,)),
                    }
                }));
                if let Err(why) = told {
                    eprintln!("quickjs: couldn't tell {generation}'s call of what it got: {why}");
                }
                settle(loaded);
                // Drop a replaced version once its remaining work finishes.
                if current.values().all(|g| *g != generation) && apps.get(&generation).is_some_and(|a| a.calls.borrow().is_empty() && a.asks.borrow().is_empty()) {
                    apps.remove(&generation);
                }
            }
        }
    }
}

/// Drains pending QuickJS jobs, clears temporary host blobs, and runs GC when idle.
fn settle(app: &App) {
    while block_on(app.runtime.execute_pending_job()).unwrap_or(false) {}
    if app.calls.borrow().is_empty() && app.asks.borrow().is_empty() {
        app.blobs.borrow_mut().by_id.clear();
        block_on(app.runtime.run_gc());
    }
}

/// Makes a runtime of `app`'s version, loads its module and describes it.
fn start(device: &Arc<Device>, own: &mpsc::UnboundedSender<Command>, generation: u64, app: &str, files: BTreeMap<String, Vec<u8>>, entry: &str) -> Result<(App, String)> {
    let runtime = AsyncRuntime::new()?;
    let source_files = Arc::new(std::sync::Mutex::new(files));
    block_on(async {
        runtime.set_memory_limit(MEMORY).await;
        runtime.set_max_stack_size(STACK).await;
        runtime.set_loader(Resolve, Modules { files: source_files.clone() }).await;
    });
    let context = block_on(AsyncContext::full(&runtime))?;
    let loaded = App { asks: Rc::default(), calls: Rc::default(), blobs: Rc::default(), last_used: tokio::time::Instant::now(), context, runtime };
    let said = json!({ "device": device.said() }).to_string();
    let why = |e: rquickjs::CaughtError| anyhow::anyhow!("{e}");
    // Its modules run until they wait; what they threw is in their promises.
    let imports = block_on(loaded.context.with(|ctx| -> Result<_> {
        let host = host(&ctx, device, own, generation, app, &loaded).map_err(|e| anyhow::anyhow!("{e}"))?;
        ctx.globals().set("__host", host).map_err(|e| anyhow::anyhow!("{e}"))?;
        web(&ctx).catch(&ctx).map_err(why)?;
        let device = Module::import(&ctx, "one:device.js").catch(&ctx).map_err(why)?;
        let app = Module::import(&ctx, format!("app:{entry}")).catch(&ctx).map_err(why)?;
        Ok((Persistent::save(&ctx, device), Persistent::save(&ctx, app)))
    }))?;
    settle(&loaded);
    // Free uncompressed source files once modules are loaded and compiled.
    source_files.lock().unwrap_or_else(|e| e.into_inner()).clear();
    let described = block_on(loaded.context.with(|ctx| -> Result<String> {
        let mut namespace = None;
        for (name, promise) in [("device.js", imports.0), (entry, imports.1)] {
            match promise.restore(&ctx).map_err(|e| anyhow::anyhow!("{e}"))?.result::<Value>() {
                Some(Err(error)) => return Err(anyhow::anyhow!("{name}: {}", rquickjs::CaughtError::from_error(&ctx, error))),
                None => anyhow::bail!("{name} didn't finish loading"),
                Some(Ok(loaded)) => namespace = Some(loaded),
            }
        }
        let namespace = namespace.context("its module")?;
        let device: Object = ctx.eval("globalThis[Symbol.for('one.device')]").map_err(|e| anyhow::anyhow!("{e}"))?;
        let network: Function = device.get("network").map_err(|e| anyhow::anyhow!("{e}"))?;
        network.call::<_, ()>((This(device.clone()), said)).catch(&ctx).map_err(why)?;
        let load: Function = device.get("load").map_err(|e| anyhow::anyhow!("{e}"))?;
        load.call::<_, String>((This(device), app, namespace)).catch(&ctx).map_err(why)
    }))?;
    block_on(loaded.runtime.run_gc());
    Ok((loaded, described))
}

/// What `device.js` asks of its host: what waits (`ask`), the bytes it keeps, its log, and the end of a call (`done`).
fn host<'js>(ctx: &Ctx<'js>, device: &Arc<Device>, own: &mpsc::UnboundedSender<Command>, generation: u64, app: &str, loaded: &App) -> rquickjs::Result<Object<'js>> {
    let (asks, calls, blobs) = (&loaded.asks, &loaded.calls, &loaded.blobs);
    let host = Object::new(ctx.clone())?;
    let next = Rc::new(Cell::new(1u64));
    {
        let (device, own, asks, blobs, app) = (device.clone(), own.clone(), asks.clone(), blobs.clone(), app.to_string());
        host.set(
            "ask",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, name: String, args: String, resolve: Function<'js>, reject: Function<'js>| {
                let id = next.get();
                next.set(id + 1);
                asks.borrow_mut().insert(id, (Persistent::save(&ctx, resolve), Persistent::save(&ctx, reject)));
                let args: Json = serde_json::from_str(&args).unwrap_or(Json::Null);
                let held = |args: &Json| {
                    let kept = blobs.borrow();
                    ::images::referenced_blobs(args).into_iter().filter_map(|b| kept.by_id.get(&b).map(|bytes| (b, bytes.clone()))).collect::<HashMap<u64, Bytes>>()
                };
                let work = match name.as_str() {
                    "sleep" => Work::Sleep(args.as_u64().unwrap_or(0)),
                    "fetch" => Work::Fetch(args.clone(), args["blob"].as_u64().and_then(|b| blobs.borrow().by_id.get(&b).cloned())),
                    "call" => Work::Call(args["what"].as_str().unwrap_or_default().to_owned(), args["args"].clone(), held(&args["args"])),
                    other => Work::Unknown(other.to_owned()),
                };
                let (device, own, app) = (device.clone(), own.clone(), app.clone());
                tokio::spawn(async move {
                    let got = work.run(&device, &app).await;
                    let _ = own.send(Command::Settle { generation, id, got });
                });
            }),
        )?;
    }
    {
        let blobs = blobs.clone();
        host.set(
            "blob",
            Function::new(ctx.clone(), move |bytes: TypedArray<'js, u8>| {
                // SAFETY: the bytes are read before anything else of this context runs.
                let copied = Bytes::copy_from_slice(unsafe { bytes.as_bytes() }.unwrap_or_default());
                blobs.borrow_mut().put(copied) as f64
            }),
        )?;
    }
    {
        let (blobs, sizes) = (blobs.clone(), blobs.clone());
        host.set(
            "read",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, id: f64, at: f64, len: f64| -> rquickjs::Result<TypedArray<'js, u8>> {
                let blobs = blobs.borrow();
                let bytes = blobs.by_id.get(&(id as u64)).ok_or_else(|| rquickjs::Exception::throw_message(&ctx, "that blob isn't kept any more"))?;
                let (from, to) = ((at as usize).min(bytes.len()), (at as usize).saturating_add(len as usize).min(bytes.len()));
                TypedArray::new(ctx, bytes[from..to].to_vec())
            }),
        )?;
        host.set("size", Function::new(ctx.clone(), move |id: f64| sizes.borrow().by_id.get(&(id as u64)).map_or(0.0, |b| b.len() as f64)))?;
    }
    let app = app.to_string();
    host.set("log", Function::new(ctx.clone(), move |level: String, line: String| eprintln!("{app} {level}: {line}")))?;
    let calls = calls.clone();
    host.set(
        "done",
        Function::new(ctx.clone(), move |id: f64, ok: bool, json: String| {
            let Some(reply) = calls.borrow_mut().remove(&(id as u64)) else { return };
            let _ = reply.send(Some(if ok { serde_json::from_str(&json).map_err(|e| e.to_string()) } else { Err(json) }));
        }),
    )?;
    Ok(host)
}

/// What a binding asks of this device, which a task does off the loop.
enum Work {
    Sleep(u64),
    /// A request, and the bytes of its body if it has some.
    Fetch(Json, Option<Bytes>),
    /// A call of a service of the device's: what, with its arguments and the blobs they name.
    Call(String, Json, HashMap<u64, Bytes>),
    Unknown(String),
}

impl Work {
    async fn run(self, device: &Arc<Device>, app: &str) -> Result<(Json, Option<Bytes>), String> {
        match self {
            Work::Sleep(ms) => {
                tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                Ok((Json::Null, None))
            }
            Work::Fetch(args, body) => {
                // A Vault item's secret is added by the edge, which a device's function never asks (a request with a `vault`).
                if args["vault"].is_string() {
                    return Err(elsewhere("Vault"));
                }
                let (head, bytes) = crate::bindings::fetch(reqwest::Client::new(), app, &args, body).await?;
                Ok((head, Some(bytes)))
            }
            Work::Call(what, args, blobs) if what == "images" => {
                let run = tokio::task::spawn_blocking(move || ::images::run(&args, &blobs)).await.map_err(|e| format!("images task failed: {e}"))?;
                run
            }
            Work::Call(what, args, blobs) => {
                let body = args["blob"].as_u64().and_then(|b| blobs.get(&b).cloned());
                let call = PlatformCall { app: app.into(), subject: None, caller: None, what, args, body };
                match device.given(call) {
                    Ok(answer) => answer.await,
                    Err(call) => Err(elsewhere(&call.what)),
                }
            }
            Work::Unknown(name) => Err(elsewhere(&name)),
        }
    }
}

/// The Web APIs that are LLRT's, as its own runtime adds them to a context.
fn web(ctx: &Ctx) -> rquickjs::Result<()> {
    // LLRT's exceptions put an accessor for `stack` on `Error.prototype` that answers a DOMException's alone, as it takes
    // QuickJS to give every other error a `stack` of its own: it's both, as the renderer's sandbox does it.
    let quickjs: Object = ctx.eval("Object.getOwnPropertyDescriptor(Error.prototype, 'stack')")?;
    llrt_exceptions::init(ctx)?;
    ctx.eval::<Function, _>(
        "(quickjs) => { const dom = Object.getOwnPropertyDescriptor(Error.prototype, 'stack'); Object.defineProperty(Error.prototype, 'stack', { configurable: true, get() { return (this instanceof DOMException ? dom : quickjs).get.call(this) }, set(stack) { (this instanceof DOMException ? dom : quickjs).set.call(this, stack) } }) }",
    )?
    .call::<_, ()>((quickjs,))?;
    llrt_url::init(ctx)?;
    llrt_util::init(ctx)?;
    llrt_stream_web::init(ctx)?;
    llrt_buffer::init(ctx)?;
    llrt_crypto::init(ctx)
}

/// What an import names, among the host's own modules (`one:`) and the app's files (`app:<path>`, as V8's loader names
/// them), where `one` is the package an app imports (`device.js` hands it).
struct Resolve;

impl Resolver for Resolve {
    fn resolve<'js>(&mut self, _: &Ctx<'js>, base: &str, name: &str, _: Option<ImportAttributes<'js>>) -> rquickjs::Result<String> {
        if name == "one" {
            return Ok("one:app".into());
        }
        // A module the host itself names, as it imports the first.
        if name.starts_with("one:") || name.starts_with("app:") {
            return Ok(name.into());
        }
        let from = base.split_once(':').map_or(base, |(_, path)| path);
        let scheme = base.split_once(':').map_or("app", |(scheme, _)| scheme);
        Ok(format!("{scheme}:{}", join(from, name)))
    }
}

/// `specifier` from the file at `from`, as a path among an app's files.
fn join(from: &str, specifier: &str) -> String {
    let mut parts: Vec<&str> = from.split('/').collect();
    parts.pop();
    for part in specifier.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    parts.join("/")
}

struct Modules {
    files: Arc<std::sync::Mutex<BTreeMap<String, Vec<u8>>>>,
}

impl Loader for Modules {
    fn load<'js>(&mut self, ctx: &Ctx<'js>, name: &str, _: Option<ImportAttributes<'js>>) -> rquickjs::Result<Module<'js, Declared>> {
        let refused = |why: String| rquickjs::Error::new_loading_message(name, why);
        let source = match name.split_once(':') {
            Some(("one", "one.js")) => ONE.to_owned(),
            Some(("one", "device.js")) => DEVICE.to_owned(),
            Some(("one", "app")) => "export const { query, mutation, fn, defineApp, Actor, schedule, onEvent, onHook, webhook, RefusedError, StatusError, ToolResult, CATEGORIES } = globalThis[Symbol.for(\"one.app\")];".to_owned(),
            Some(("app", path)) => {
                let files = self.files.lock().unwrap_or_else(|e| e.into_inner());
                let bytes = files.get(path).ok_or_else(|| refused(format!("no file {path}")))?;
                let text = std::str::from_utf8(bytes).map_err(|e| refused(e.to_string()))?;
                if path.ends_with(".ts") || path.ends_with(".mts") {
                    crate::modules::strip(path, text).map_err(|e| refused(format!("{e:#}")))?
                } else {
                    text.to_owned()
                }
            }
            _ => return Err(refused("no such module".into())),
        };
        Module::declare(ctx.clone(), name, source)
    }
}
