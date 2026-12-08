//! Device-side QuickJS runtime (`rquickjs`) for app functions placed on a user's machine.
//!
//! Runs a single QuickJS thread hosting one `AsyncRuntime` per loaded app version. Async host work
//! (`fetch`, device bindings via `Device::given`, `env.IMAGES`, timers) executes off-thread on the
//! thread's tokio runtime and settles JS promises via `Command::Settle`.
//!
//! Safety bounds per app/call:
//! - Per-call JS CPU budget (`CPU_BUDGET`) enforced via `set_interrupt_handler` across turns so a
//!   tight loop in one app cannot freeze other device tools on the shared thread.
//! - Microtask-drain cap (`MAX_MICROTASKS`) per turn so an endless promise chain cannot spin forever.
//! - Per-call `HostBlob` scoping (`Kept`) so blobs free as soon as their call ends, even while
//!   `setInterval` timers or other calls remain active.
//! - `clearTimeout`/`clearInterval` abort the underlying `tokio::time::sleep` task immediately.
use crate::bindings::PlatformCall;
use crate::device::Device;
use anyhow::{Context as _, Result};
use bytes::Bytes;
use futures_lite::future::block_on;
use rquickjs::function::This;
use rquickjs::loader::{ImportAttributes, Loader, Resolver};
use rquickjs::module::Declared;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Ctx, Exception, Function, Module, Object, Persistent, TypedArray, Value};
use serde_json::{Value as Json, json};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

/// Built-in runtime modules exposed under the `one:` scheme.
const ONE: &str = include_str!("../js/one.js");
const DEVICE: &str = include_str!("../js/device.js");

/// Memory and stack caps per app runtime to stop runaway allocations.
const MEMORY: usize = 512 << 20;
const STACK: usize = 1 << 20;

/// Drop an idle app runtime after 60 seconds with no active calls or pending asks.
const IDLE: Duration = Duration::from_secs(60);

/// Maximum JS CPU time a single call (or module load) may spend on the shared QuickJS thread.
/// Telemetry (72h `one-edge` spans) shows fastest device calls complete in 150–600 ms total
/// wall-clock (network + native I/O included) and `remote-shell run` p50 is 1.4 s / p95 is 5.6 s;
/// because I/O (`SHELL`, `FILES`, `DESKTOP`, `IMAGES`, `FETCH`) runs off-thread on tokio, pure JS
/// CPU per call is a few milliseconds. A 5 s CPU budget leaves ample headroom for heavy JSON or
/// cold TypeScript compilation on loaded laptops/phones while keeping worst-case stalls well below
/// RPC timeouts.
const CPU_BUDGET: Duration = Duration::from_secs(5);

/// Maximum QuickJS microtasks drained in a single turn before failing the app as stuck.
const MAX_MICROTASKS: usize = 10_000;

/// Per-runtime interrupt deadline shared lock-free with QuickJS's interrupt handler.
struct Budget {
    epoch: Instant,
    /// Nanoseconds since `epoch`, or `0` when disarmed.
    deadline_ns: AtomicU64,
    tripped: AtomicBool,
}

impl Budget {
    fn new() -> Self {
        Self { epoch: Instant::now(), deadline_ns: AtomicU64::new(0), tripped: AtomicBool::new(false) }
    }

    fn arm(&self, remaining: Duration) -> Instant {
        let now = Instant::now();
        let now_ns = u64::try_from(now.saturating_duration_since(self.epoch).as_nanos()).unwrap_or(u64::MAX);
        let add_ns = u64::try_from(remaining.as_nanos()).unwrap_or(u64::MAX);
        let deadline = now_ns.saturating_add(add_ns).max(1);
        self.tripped.store(false, Ordering::Relaxed);
        self.deadline_ns.store(deadline, Ordering::Relaxed);
        now
    }

    fn disarm(&self) {
        self.deadline_ns.store(0, Ordering::Relaxed);
    }

    fn check(&self) -> bool {
        let deadline = self.deadline_ns.load(Ordering::Relaxed);
        if deadline == 0 {
            return false;
        }
        let now_ns = u64::try_from(self.epoch.elapsed().as_nanos()).unwrap_or(u64::MAX);
        if now_ns >= deadline {
            self.tripped.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    fn tripped(&self) -> bool {
        self.tripped.load(Ordering::Relaxed)
    }
}

/// RAII guard that arms `Budget` for one JS turn and always disarms it on exit.
struct BudgetGuard<'a> {
    budget: &'a Budget,
    started: Instant,
}

impl<'a> BudgetGuard<'a> {
    fn arm(budget: &'a Budget, remaining: Duration) -> Self {
        let started = budget.arm(remaining);
        Self { budget, started }
    }

    fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }
}

impl Drop for BudgetGuard<'_> {
    fn drop(&mut self) {
        self.budget.disarm();
    }
}

/// Host-managed byte buffers (`HostBlob`), scoped to each call's id so they free when that call ends.
#[derive(Default)]
struct Kept {
    next: u64,
    by_id: HashMap<u64, Bytes>,
    by_call: HashMap<Option<u64>, Vec<u64>>,
}

impl Kept {
    fn put(&mut self, call: Option<u64>, bytes: Bytes) -> u64 {
        self.next += 1;
        let id = self.next;
        self.by_id.insert(id, bytes);
        self.by_call.entry(call).or_default().push(id);
        id
    }

    fn release(&mut self, id: u64) {
        self.by_id.remove(&id);
    }

    fn release_call(&mut self, call: u64) {
        if let Some(ids) = self.by_call.remove(&Some(call)) {
            for id in ids {
                self.by_id.remove(&id);
            }
        }
    }

    fn clear_unscoped(&mut self) {
        if let Some(ids) = self.by_call.remove(&None) {
            for id in ids {
                self.by_id.remove(&id);
            }
        }
    }

    fn clear(&mut self) {
        self.by_id.clear();
        self.by_call.clear();
    }
}

/// Aborts its tokio task when dropped (on timer clear or app eviction).
struct AbortOnDrop(tokio::task::AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Pending async host operation (`fetch`, `call`, `sleep`).
struct Ask {
    resolve: Persistent<Function<'static>>,
    reject: Persistent<Function<'static>>,
    call: Option<u64>,
    is_sleep: bool,
    _abort: AbortOnDrop,
}

enum SettleError {
    CpuBudget,
    MicrotaskLimit,
    Exception(String),
}

fn cpu_budget_error(app: &str) -> String {
    format!("app '{app}' exceeded its QuickJS CPU budget of {} ms", CPU_BUDGET.as_millis())
}

fn microtask_limit_error(app: &str) -> String {
    format!("app '{app}' exceeded the QuickJS microtask limit ({MAX_MICROTASKS} pending jobs per turn)")
}

/// Result of a device-side app call: JSON value on success, or JSON-encoded error details.
pub type Answer = Result<Json, String>;

enum Command {
    Load { app: String, files: BTreeMap<String, Vec<u8>>, entry: String, done: oneshot::Sender<Result<String>> },
    Loaded { app: String, reply: oneshot::Sender<bool> },
    Call { app: String, export: String, args: Json, subject: Option<String>, caller: Option<Json>, reply: oneshot::Sender<Option<Answer>> },
    /// Completion of an off-thread host ask (`fetch`, `call`, or `sleep`).
    Settle { generation: u64, id: u64, got: Result<(Json, Option<Bytes>), String> },
}

/// Handle to the single background QuickJS runtime thread.
pub struct Quick {
    tx: mpsc::UnboundedSender<Command>,
}

impl Quick {
    /// Starts the QuickJS thread. `device` handles device-only bindings.
    pub fn start(device: Arc<Device>) -> Quick {
        let (tx, rx) = mpsc::unbounded_channel();
        let own = tx.clone();
        std::thread::Builder::new()
            .name("quickjs".into())
            .spawn(move || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("tokio runtime for quickjs");
                rt.block_on(run(device, own, rx));
            })
            .expect("quickjs thread starts");
        Quick { tx }
    }

    /// Loads `app` and returns its JSON manifest (`describe` in `js/one.js`).
    pub async fn load(&self, app: &str, files: BTreeMap<String, Vec<u8>>, entry: &str) -> Result<String> {
        let (done, wait) = oneshot::channel();
        let _ = self.tx.send(Command::Load { app: app.into(), files, entry: entry.into(), done });
        wait.await.context("quickjs thread stopped")?
    }

    /// Returns whether `app` currently has a live runtime loaded.
    pub async fn loaded(&self, app: &str) -> bool {
        let (reply, wait) = oneshot::channel();
        let _ = self.tx.send(Command::Loaded { app: app.into(), reply });
        wait.await.unwrap_or(false)
    }

    /// Invokes `export` on the currently loaded version of `app`.
    /// Returns `None` if `app` is not loaded (for example, after idle eviction or budget eviction).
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
        async move { wait.await.unwrap_or_else(|_| Some(Err("quickjs thread stopped".to_string()))) }
    }
}

/// One loaded version of an app: its QuickJS runtime, in-flight calls, and pending asks.
/// Field order ensures JS `Persistent` handles in `asks` drop before `context` and `runtime`.
struct App {
    name: String,
    asks: Rc<RefCell<HashMap<u64, Ask>>>,
    calls: Rc<RefCell<HashMap<u64, oneshot::Sender<Option<Answer>>>>>,
    /// Active calls (including `waitUntil` phase) mapped to cumulative JS CPU time spent so far.
    live_calls: Rc<RefCell<HashMap<u64, Duration>>>,
    /// Call currently running JS on the QuickJS thread, used to scope blobs and asks.
    active_call: Rc<Cell<Option<u64>>>,
    blobs: Rc<RefCell<Kept>>,
    budget: Arc<Budget>,
    last_used: tokio::time::Instant,
    context: AsyncContext,
    runtime: AsyncRuntime,
}

impl App {
    fn is_idle(&self) -> bool {
        self.calls.borrow().is_empty() && self.live_calls.borrow().is_empty() && self.asks.borrow().is_empty()
    }

    /// True when no tool calls or non-timer host ops are active (only background `setInterval`/`setTimeout` sleeps remain).
    fn only_timers(&self) -> bool {
        self.calls.borrow().is_empty()
            && self.live_calls.borrow().is_empty()
            && self.asks.borrow().values().all(|a| a.is_sleep)
    }
}

/// StatusError payload for bindings not available on a device host.
fn elsewhere(what: &str) -> String {
    json!({ "name": "StatusError", "code": "failed_precondition", "reason": "ELSEWHERE", "message": format!("This device has no {what}: a function that reaches it is placed where it is (its placement).") })
        .to_string()
}

/// Clears pending handles and runs GC before dropping an `App` so QuickJS frees any cyclic closures
/// (such as a cancelled `setInterval` timer) before `JS_FreeRuntime` runs.
fn drop_app(loaded: App) {
    loaded.asks.borrow_mut().clear();
    loaded.blobs.borrow_mut().clear();
    loaded.live_calls.borrow_mut().clear();
    block_on(loaded.runtime.run_gc());
    drop(loaded);
}

/// Fails all in-flight calls for `generation` with `message` and evicts its runtime so the
/// shared QuickJS thread stays healthy for other apps and reloads cleanly on the next call.
fn fail_and_evict(apps: &mut HashMap<u64, App>, current: &mut HashMap<String, u64>, generation: u64, message: String) {
    let error = json!({ "name": "Error", "message": message }).to_string();
    if let Some(loaded) = apps.remove(&generation) {
        for (_, reply) in loaded.calls.borrow_mut().drain() {
            let _ = reply.send(Some(Err(error.clone())));
        }
        drop_app(loaded);
    }
    current.retain(|_, g| *g != generation);
}

async fn run(device: Arc<Device>, own: mpsc::UnboundedSender<Command>, mut rx: mpsc::UnboundedReceiver<Command>) {
    let mut apps: HashMap<u64, App> = HashMap::new();
    let mut current: HashMap<String, u64> = HashMap::new();
    let mut generations = 0u64;
    let mut sweep = tokio::time::interval(Duration::from_secs(15));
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
                        a.is_idle() && (current.values().all(|c| c != *g) || now.saturating_duration_since(a.last_used) >= IDLE)
                    })
                    .map(|(g, _)| *g)
                    .collect();
                for g in expired {
                    if let Some(loaded) = apps.remove(&g) {
                        drop_app(loaded);
                    }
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
                        // Drop a replaced version once it has no active calls (dropping cancels any background timers).
                        if apps.get(&old).is_some_and(App::only_timers)
                            && let Some(loaded) = apps.remove(&old)
                        {
                            drop_app(loaded);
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
                let Some(&generation) = current.get(&app) else {
                    let _ = reply.send(None);
                    continue;
                };
                let Some(loaded) = apps.get_mut(&generation) else {
                    let _ = reply.send(None);
                    continue;
                };
                loaded.last_used = tokio::time::Instant::now();
                static IDS: AtomicU64 = AtomicU64::new(1);
                let id = IDS.fetch_add(1, Ordering::Relaxed);
                loaded.calls.borrow_mut().insert(id, reply);
                loaded.live_calls.borrow_mut().insert(id, Duration::ZERO);
                let caller = caller.map(|c| c.to_string()).unwrap_or_default();

                let (sent, settled, tripped, elapsed) = {
                    loaded.active_call.set(Some(id));
                    let guard = BudgetGuard::arm(&loaded.budget, CPU_BUDGET);
                    let sent = block_on(loaded.context.with(|ctx| -> Result<()> {
                        let device: Object = ctx.eval("globalThis[Symbol.for('one.device')]").map_err(|e| anyhow::anyhow!("{e}"))?;
                        let call: Function = device.get("call").map_err(|e| anyhow::anyhow!("{e}"))?;
                        call.call::<_, ()>((This(device), id as f64, app.clone(), export, args.to_string(), subject, caller))
                            .catch(&ctx)
                            .map_err(|e| anyhow::anyhow!("{e}"))
                    }));
                    let settled = if sent.is_ok() && !loaded.budget.tripped() { settle(loaded) } else { Ok(()) };
                    let tripped = loaded.budget.tripped();
                    let elapsed = guard.elapsed();
                    drop(guard);
                    loaded.active_call.set(None);
                    (sent, settled, tripped, elapsed)
                };

                if tripped || matches!(settled, Err(SettleError::CpuBudget)) {
                    fail_and_evict(&mut apps, &mut current, generation, cpu_budget_error(&app));
                    continue;
                }
                if matches!(settled, Err(SettleError::MicrotaskLimit)) {
                    fail_and_evict(&mut apps, &mut current, generation, microtask_limit_error(&app));
                    continue;
                }
                if let Err(why) = sent {
                    loaded.live_calls.borrow_mut().remove(&id);
                    loaded.blobs.borrow_mut().release_call(id);
                    if let Some(reply) = loaded.calls.borrow_mut().remove(&id) {
                        let _ = reply.send(Some(Err(json!({ "name": "Error", "message": format!("{why:#}") }).to_string())));
                    }
                    maybe_gc(loaded);
                    continue;
                }
                if let Err(SettleError::Exception(msg)) = settled {
                    eprintln!("quickjs: uncaught job error in {app}: {msg}");
                    fail_and_evict(&mut apps, &mut current, generation, format!("app '{app}' failed in QuickJS: {msg}"));
                    continue;
                }
                let exceeded = {
                    let mut live = loaded.live_calls.borrow_mut();
                    if let Some(used) = live.get_mut(&id) {
                        *used += elapsed;
                        *used >= CPU_BUDGET
                    } else {
                        false
                    }
                };
                if exceeded {
                    fail_and_evict(&mut apps, &mut current, generation, cpu_budget_error(&app));
                    continue;
                }
                maybe_gc(loaded);
            }
            Command::Settle { generation, id, got } => {
                let Some(loaded) = apps.get_mut(&generation) else { continue };
                let Some(ask) = loaded.asks.borrow_mut().remove(&id) else { continue };
                loaded.last_used = tokio::time::Instant::now();
                let owner = ask.call.filter(|c| loaded.live_calls.borrow().contains_key(c));
                let remaining = match owner {
                    Some(c) => {
                        let used = loaded.live_calls.borrow().get(&c).copied().unwrap_or(Duration::ZERO);
                        CPU_BUDGET.saturating_sub(used)
                    }
                    None => CPU_BUDGET,
                };
                if remaining.is_zero() {
                    let app_name = loaded.name.clone();
                    fail_and_evict(&mut apps, &mut current, generation, cpu_budget_error(&app_name));
                    continue;
                }

                let (told, settled, tripped, elapsed) = {
                    loaded.active_call.set(owner);
                    let guard = BudgetGuard::arm(&loaded.budget, remaining);
                    let told = block_on(loaded.context.with(|ctx| -> rquickjs::Result<()> {
                        match got {
                            Ok((mut value, bytes)) => {
                                if let Some(bytes) = bytes {
                                    let blob = loaded.blobs.borrow_mut().put(owner, bytes);
                                    if let Some(value) = value.as_object_mut() {
                                        value.insert("blob".into(), json!(blob));
                                    } else if value.is_null() {
                                        value = json!({ "blob": blob });
                                    }
                                }
                                let text = if value.is_null() { String::new() } else { value.to_string() };
                                ask.resolve.restore(&ctx)?.call::<_, ()>((text,))
                            }
                            Err(why) => ask.reject.restore(&ctx)?.call::<_, ()>((why,)),
                        }
                    }));
                    let settled = if told.is_ok() && !loaded.budget.tripped() { settle(loaded) } else { Ok(()) };
                    let tripped = loaded.budget.tripped();
                    let elapsed = guard.elapsed();
                    drop(guard);
                    loaded.active_call.set(None);
                    (told, settled, tripped, elapsed)
                };

                if tripped || matches!(settled, Err(SettleError::CpuBudget)) {
                    let app_name = loaded.name.clone();
                    fail_and_evict(&mut apps, &mut current, generation, cpu_budget_error(&app_name));
                    continue;
                }
                if matches!(settled, Err(SettleError::MicrotaskLimit)) {
                    let app_name = loaded.name.clone();
                    fail_and_evict(&mut apps, &mut current, generation, microtask_limit_error(&app_name));
                    continue;
                }
                if let Err(why) = told {
                    eprintln!("quickjs: failed to settle ask {id} in {}: {why}", loaded.name);
                    if let Some(c) = owner {
                        loaded.live_calls.borrow_mut().remove(&c);
                        loaded.blobs.borrow_mut().release_call(c);
                        if let Some(reply) = loaded.calls.borrow_mut().remove(&c) {
                            let _ = reply.send(Some(Err(json!({ "name": "Error", "message": format!("{why}") }).to_string())));
                        }
                    }
                } else if let Err(SettleError::Exception(msg)) = settled {
                    let app_name = loaded.name.clone();
                    eprintln!("quickjs: uncaught job error in {app_name}: {msg}");
                    fail_and_evict(&mut apps, &mut current, generation, format!("app '{app_name}' failed in QuickJS: {msg}"));
                    continue;
                } else if let Some(c) = owner {
                    let exceeded = {
                        let mut live = loaded.live_calls.borrow_mut();
                        if let Some(used) = live.get_mut(&c) {
                            *used += elapsed;
                            *used >= CPU_BUDGET
                        } else {
                            false
                        }
                    };
                    if exceeded {
                        let app_name = loaded.name.clone();
                        fail_and_evict(&mut apps, &mut current, generation, cpu_budget_error(&app_name));
                        continue;
                    }
                } else if loaded.asks.borrow().values().all(|a| a.call.is_some() || a.is_sleep) {
                    loaded.blobs.borrow_mut().clear_unscoped();
                }

                maybe_gc(loaded);
                // Drop a replaced version once its active calls finish (cancelling any background timers).
                if current.values().all(|g| *g != generation)
                    && apps.get(&generation).is_some_and(App::only_timers)
                    && let Some(loaded) = apps.remove(&generation)
                {
                    drop_app(loaded);
                }
            }
        }
    }
    for (_, loaded) in apps.drain() {
        drop_app(loaded);
    }
}

/// Drains pending QuickJS microtasks up to `MAX_MICROTASKS`, stopping on CPU budget or uncaught errors.
fn settle(app: &App) -> Result<(), SettleError> {
    let mut drained = 0usize;
    loop {
        match block_on(app.runtime.execute_pending_job()) {
            Ok(true) => {
                drained += 1;
                if app.budget.tripped() {
                    return Err(SettleError::CpuBudget);
                }
                if drained >= MAX_MICROTASKS {
                    return Err(SettleError::MicrotaskLimit);
                }
            }
            Ok(false) => return Ok(()),
            Err(err) => {
                if app.budget.tripped() {
                    return Err(SettleError::CpuBudget);
                }
                let message = block_on(err.0.with(|ctx| rquickjs::CaughtError::from_error(&ctx, rquickjs::Error::Exception).to_string()));
                return Err(SettleError::Exception(message));
            }
        }
    }
}

/// Runs QuickJS GC and clears any leftover unscoped blobs once an app has no active calls or non-timer ops.
fn maybe_gc(app: &App) {
    if app.is_idle() {
        app.blobs.borrow_mut().clear();
        block_on(app.runtime.run_gc());
    } else if app.only_timers() {
        app.blobs.borrow_mut().clear_unscoped();
        block_on(app.runtime.run_gc());
    }
}

/// Creates an isolated QuickJS runtime for `app`, imports its module, and returns its manifest.
fn start(device: &Arc<Device>, own: &mpsc::UnboundedSender<Command>, generation: u64, app: &str, files: BTreeMap<String, Vec<u8>>, entry: &str) -> Result<(App, String)> {
    let runtime = AsyncRuntime::new()?;
    let budget = Arc::new(Budget::new());
    let check = budget.clone();
    let source_files = Arc::new(std::sync::Mutex::new(files));
    block_on(async {
        runtime.set_memory_limit(MEMORY).await;
        runtime.set_max_stack_size(STACK).await;
        runtime.set_loader(Resolve, Modules { files: source_files.clone() }).await;
        runtime.set_interrupt_handler(Some(Box::new(move || check.check()))).await;
    });
    let context = block_on(AsyncContext::full(&runtime))?;
    let loaded = App {
        name: app.to_string(),
        asks: Rc::default(),
        calls: Rc::default(),
        live_calls: Rc::default(),
        active_call: Rc::new(Cell::new(None)),
        blobs: Rc::default(),
        budget,
        last_used: tokio::time::Instant::now(),
        context,
        runtime,
    };
    let said = json!({ "device": device.said() }).to_string();
    let why = |e: rquickjs::CaughtError| anyhow::anyhow!("{e}");

    let described = {
        let _guard = BudgetGuard::arm(&loaded.budget, CPU_BUDGET);
        // Import host and app modules; top-level rejections surface in the returned promises.
        let imports = block_on(loaded.context.with(|ctx| -> Result<_> {
            let host = host(&ctx, device, own, generation, app, &loaded).map_err(|e| anyhow::anyhow!("{e}"))?;
            ctx.globals().set("__host", host).map_err(|e| anyhow::anyhow!("{e}"))?;
            web(&ctx).catch(&ctx).map_err(why)?;
            let device = Module::import(&ctx, "one:device.js").catch(&ctx).map_err(why)?;
            let app = Module::import(&ctx, format!("app:{entry}")).catch(&ctx).map_err(why)?;
            Ok((Persistent::save(&ctx, device), Persistent::save(&ctx, app)))
        }));
        // Free uncompressed source files once modules are loaded and compiled.
        source_files.lock().unwrap_or_else(|e| e.into_inner()).clear();
        if loaded.budget.tripped() {
            anyhow::bail!("{} while loading", cpu_budget_error(app));
        }
        let imports = imports?;
        match settle(&loaded) {
            Ok(()) => {}
            Err(SettleError::CpuBudget) => anyhow::bail!("{} while loading", cpu_budget_error(app)),
            Err(SettleError::MicrotaskLimit) => anyhow::bail!("{} while loading", microtask_limit_error(app)),
            Err(SettleError::Exception(msg)) => anyhow::bail!("app '{app}' failed while loading: {msg}"),
        }
        let described = block_on(loaded.context.with(|ctx| -> Result<String> {
            let mut namespace = None;
            for (name, promise) in [("device.js", imports.0), (entry, imports.1)] {
                match promise.restore(&ctx).map_err(|e| anyhow::anyhow!("{e}"))?.result::<Value>() {
                    Some(Err(error)) => return Err(anyhow::anyhow!("{name}: {}", rquickjs::CaughtError::from_error(&ctx, error))),
                    None => anyhow::bail!("{name} didn't finish loading"),
                    Some(Ok(loaded)) => namespace = Some(loaded),
                }
            }
            let namespace = namespace.context("app module namespace missing")?;
            let device: Object = ctx.eval("globalThis[Symbol.for('one.device')]").map_err(|e| anyhow::anyhow!("{e}"))?;
            let network: Function = device.get("network").map_err(|e| anyhow::anyhow!("{e}"))?;
            network.call::<_, ()>((This(device.clone()), said)).catch(&ctx).map_err(why)?;
            let load: Function = device.get("load").map_err(|e| anyhow::anyhow!("{e}"))?;
            load.call::<_, String>((This(device), app, namespace)).catch(&ctx).map_err(why)
        }));
        if loaded.budget.tripped() {
            anyhow::bail!("{} while loading", cpu_budget_error(app));
        }
        described?
    };

    block_on(loaded.runtime.run_gc());
    Ok((loaded, described))
}

/// Installs the `__host` bridge object consumed by `device.js`.
fn host<'js>(ctx: &Ctx<'js>, device: &Arc<Device>, own: &mpsc::UnboundedSender<Command>, generation: u64, app: &str, loaded: &App) -> rquickjs::Result<Object<'js>> {
    let (asks, calls, live_calls, active_call, blobs) = (&loaded.asks, &loaded.calls, &loaded.live_calls, &loaded.active_call, &loaded.blobs);
    let host = Object::new(ctx.clone())?;
    let next = Rc::new(Cell::new(1u64));
    {
        let (device, own, asks, live_calls, active_call, blobs, app) =
            (device.clone(), own.clone(), asks.clone(), live_calls.clone(), active_call.clone(), blobs.clone(), app.to_string());
        host.set(
            "ask",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, name: String, args: String, resolve: Function<'js>, reject: Function<'js>| -> rquickjs::Result<f64> {
                let args: Json = serde_json::from_str(&args).map_err(|e| Exception::throw_message(&ctx, &format!("invalid host ask args: {e}")))?;
                let id = next.get();
                next.set(id + 1);
                let call = active_call.get().filter(|c| live_calls.borrow().contains_key(c));
                let is_sleep = name == "sleep";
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
                let handle = tokio::spawn(async move {
                    let got = work.run(&device, &app).await;
                    let _ = own.send(Command::Settle { generation, id, got });
                });
                asks.borrow_mut().insert(
                    id,
                    Ask {
                        resolve: Persistent::save(&ctx, resolve),
                        reject: Persistent::save(&ctx, reject),
                        call,
                        is_sleep,
                        _abort: AbortOnDrop(handle.abort_handle()),
                    },
                );
                Ok(id as f64)
            }),
        )?;
    }
    {
        let asks = asks.clone();
        host.set(
            "cancel",
            Function::new(ctx.clone(), move |id: f64| {
                // Removing the Ask drops it, which aborts the underlying tokio task.
                asks.borrow_mut().remove(&(id as u64));
            }),
        )?;
    }
    {
        let (blobs, live_calls, active_call) = (blobs.clone(), live_calls.clone(), active_call.clone());
        host.set(
            "blob",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, bytes: TypedArray<'js, u8>| -> rquickjs::Result<f64> {
                // SAFETY: bytes are copied immediately before any other JS in this context runs.
                let slice = unsafe { bytes.as_bytes() }.ok_or_else(|| Exception::throw_type(&ctx, "detached ArrayBuffer"))?;
                let copied = Bytes::copy_from_slice(slice);
                let call = active_call.get().filter(|c| live_calls.borrow().contains_key(c));
                Ok(blobs.borrow_mut().put(call, copied) as f64)
            }),
        )?;
    }
    {
        let (blobs, sizes, release) = (blobs.clone(), blobs.clone(), blobs.clone());
        host.set(
            "read",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, id: f64, at: f64, len: f64| -> rquickjs::Result<TypedArray<'js, u8>> {
                let slice = {
                    let blobs = blobs.borrow();
                    let bytes = blobs.by_id.get(&(id as u64)).ok_or_else(|| Exception::throw_message(&ctx, "blob has already been released"))?;
                    let start = (at.max(0.0) as usize).min(bytes.len());
                    let end = start.saturating_add(len.max(0.0) as usize).min(bytes.len());
                    bytes[start..end].to_vec()
                };
                TypedArray::new(ctx, slice)
            }),
        )?;
        host.set("size", Function::new(ctx.clone(), move |id: f64| sizes.borrow().by_id.get(&(id as u64)).map_or(0.0, |b| b.len() as f64)))?;
        host.set("release", Function::new(ctx.clone(), move |id: f64| release.borrow_mut().release(id as u64)))?;
    }
    let app = app.to_string();
    // Only a host that keeps databases has `sql`: elsewhere, a function that reaches one is placed on a server.
    if let Some(databases) = device.databases.clone() {
        let app = app.clone();
        host.set(
            "sql",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, query: String, bindings: String, reading: bool, subject: Option<String>| -> rquickjs::Result<String> {
                let failed = |e: String| Exception::throw_message(&ctx, &e);
                let bindings: Json = serde_json::from_str(&bindings).map_err(|e| failed(e.to_string()))?;
                databases.exec(&app, subject.as_deref(), &query, &bindings, reading).map(|answer| answer.to_string()).map_err(|e| failed(format!("{e:#}")))
            }),
        )?;
    }
    host.set("log", Function::new(ctx.clone(), move |level: String, line: String| eprintln!("{app} {level}: {line}")))?;
    {
        let (calls, live_calls, blobs) = (calls.clone(), live_calls.clone(), blobs.clone());
        host.set(
            "done",
            Function::new(ctx.clone(), move |id: f64, ok: bool, json: String, release_now: bool| {
                let id = id as u64;
                if release_now {
                    live_calls.borrow_mut().remove(&id);
                    blobs.borrow_mut().release_call(id);
                }
                let Some(reply) = calls.borrow_mut().remove(&id) else { return };
                let _ = reply.send(Some(if ok { serde_json::from_str(&json).map_err(|e| e.to_string()) } else { Err(json) }));
            }),
        )?;
    }
    {
        let (live_calls, blobs) = (live_calls.clone(), blobs.clone());
        host.set(
            "releaseCall",
            Function::new(ctx.clone(), move |id: f64| {
                let id = id as u64;
                live_calls.borrow_mut().remove(&id);
                blobs.borrow_mut().release_call(id);
            }),
        )?;
    }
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
                tokio::task::spawn_blocking(move || ::images::run(&args, &blobs)).await.map_err(|e| format!("images task failed: {e}"))?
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
