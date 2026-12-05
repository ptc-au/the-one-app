//! The runtime for the model checker (`tooling/explore/runtime.ts`), as workerd is for Miniflare: the real engine,
//! scheduler, bindings and SQLite, run by JSON lines on stdin and stdout, where every answer from outside it is the
//! model checker's. A binding the server would do (`env.APPS`, `env.BLOBS`, `env.SECRETS`, `fetch`, a timer) goes out
//! as `{"binding": …}` and waits for its `got`; the time is the one each command carries, and randomness comes from
//! the seed its run was reset with; databases, actors and Workers run for real. It reads one command at a time, and
//! once it has nothing left to do but wait on the model checker it says `{"idle": <the command's seq>}`. WebCrypto's
//! ops run on one thread, in the order they're asked, so every run of the same choices is the same.
//!
//!     explore build <app's folder> <app> <archive>    builds an app as a deploy does, into an archive
//!     explore                                            runs commands: load, reset, call, alarm, sql, got, kill
use runtime::actor::{ActorHost, ActorId};
use runtime::apps::{Built, Tools, bundle};
use runtime::bindings::{Answers, Platform, PlatformAnswer, PlatformCall};
use runtime::database::bucket::{BucketStore, Codec, List, Listed, Page, WriteStatus};
use runtime::database::lease::Seen;
use runtime::engine::{ActorKey, Engine, Got, Invocation, Options, What};
use runtime::scheduler::Task;
use serde_json::{Value, json};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashMap};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};

fn say(msg: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{msg}");
    let _ = out.flush();
}

/// The model checker, answering what the host would.
struct Checker {
    host: RefCell<Option<runtime::engine::Shared>>,
    next: Cell<u64>,
    /// The bindings it was asked for and hasn't answered, by id.
    asked: RefCell<HashMap<u64, oneshot::Sender<Got>>>,
    /// The time, in ms since the Unix epoch.
    now: Cell<u64>,
    /// splitmix64's state.
    random: Cell<u64>,
    /// What `env.ENVIRONMENT` has, as the run was reset with.
    environment: RefCell<serde_json::Map<String, Value>>,
    /// Which command started each task: the model checker's request it belongs to.
    started: RefCell<HashMap<Task, u64>>,
}

impl Checker {
    /// How many bindings it was asked for wait on its answer: one whose task was killed waits no more.
    fn waiting(&self) -> usize {
        let mut asked = self.asked.borrow_mut();
        asked.retain(|_, tx| !tx.is_closed());
        asked.len()
    }

    fn random(&self) -> u64 {
        let s = self.random.get().wrapping_add(0x9e3779b97f4a7c15);
        self.random.set(s);
        let z = (s ^ (s >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        let z = (z ^ (z >> 27)).wrapping_mul(0x94d049bb133111eb);
        z ^ (z >> 31)
    }
}

impl Answers for Checker {
    fn answers(&self, name: &str) -> bool {
        matches!(name, "platform" | "fetch" | "sleep" | "time" | "random" | "randomBytes" | "environment")
    }

    fn wait(self: Rc<Self>, task: Task, _call: u32, name: String, mut args: Value) -> futures::future::LocalBoxFuture<'static, Got> {
        let id = self.next.get() + 1;
        self.next.set(id);
        let (tx, rx) = oneshot::channel();
        self.asked.borrow_mut().insert(id, tx);
        // A body kept in the host goes as text, for the model checker to read, and who the call is for and from, as
        // the server is told (`PlatformCall`).
        let (mut subject, mut caller) = (Value::Null, Value::Null);
        if let Some(host) = self.host.borrow().as_ref() {
            let h = host.borrow();
            if let Some(bytes) = args["blob"].as_u64().and_then(|blob| h.blobs.get(blob)) {
                args["body"] = json!(String::from_utf8_lossy(&bytes));
            }
            if let Some(running) = h.tasks.get(&task) {
                subject = json!(running.log.subject);
                caller = running.caller.as_deref().and_then(|c| serde_json::from_str(c).ok()).unwrap_or_default();
            }
        }
        let request = self.started.borrow().get(&task).copied();
        say(json!({ "binding": { "id": id, "task": task, "request": request, "name": name, "args": args, "subject": subject, "caller": caller } }));
        Box::pin(async move { rx.await.unwrap_or_else(|_| Got::Failed("the run ended".into())) })
    }

    fn now(&self, _task: Task, name: &str, args: &Value) -> Got {
        match name {
            "time" => Got::Time(self.now.get() * 1_000_000),
            "random" => Got::Number((self.random() >> 11) as f64 / (1u64 << 53) as f64),
            "randomBytes" => {
                let len = args.as_u64().unwrap_or(0) as usize;
                Got::Bytes((0..len).map(|_| self.random() as u8).collect())
            }
            "environment" => match self.environment.borrow().get(args.as_str().unwrap_or_default()) {
                Some(value) => Got::Value(value.clone()),
                None => Got::Failed(format!("This server's environment has no {args}")),
            },
            _ => Got::Failed(format!("the model checker gives no {name}")),
        }
    }
}

/// The server's part: none, since every platform binding is the model checker's; a database is kept plain.
struct NoServer;

impl Platform for NoServer {
    fn call(&self, call: PlatformCall) -> futures::future::BoxFuture<'static, PlatformAnswer> {
        Box::pin(async move { Err(format!("no server gives {}", call.what)) })
    }
}

/// A bucket in memory, each write a new etag.
#[derive(Default)]
struct Memory {
    objects: Mutex<BTreeMap<String, (Vec<u8>, u64)>>,
    writes: std::sync::atomic::AtomicU64,
}

impl Memory {
    fn put(&self, objects: &mut BTreeMap<String, (Vec<u8>, u64)>, key: &str, data: &[u8]) {
        let etag = self.writes.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        objects.insert(key.into(), (data.to_vec(), etag));
    }
}

impl BucketStore for Memory {
    fn read(&self, key: &str) -> anyhow::Result<Option<(Vec<u8>, String)>> {
        Ok(self.objects.lock().unwrap().get(key).map(|(b, e)| (b.clone(), e.to_string())))
    }

    fn write_if_absent(&self, key: &str, data: &[u8]) -> anyhow::Result<WriteStatus> {
        let mut objects = self.objects.lock().unwrap();
        if objects.contains_key(key) {
            return Ok(WriteStatus::Exists);
        }
        self.put(&mut objects, key, data);
        Ok(WriteStatus::Ok)
    }

    fn write_if_match(&self, key: &str, data: &[u8], etag: Option<&str>) -> anyhow::Result<WriteStatus> {
        let mut objects = self.objects.lock().unwrap();
        if objects.get(key).map(|(_, e)| e.to_string()).as_deref() != etag {
            return Ok(WriteStatus::Exists);
        }
        self.put(&mut objects, key, data);
        Ok(WriteStatus::Ok)
    }

    fn write(&self, key: &str, data: &[u8]) -> anyhow::Result<()> {
        let mut objects = self.objects.lock().unwrap();
        self.put(&mut objects, key, data);
        Ok(())
    }

    fn page(&self, list: &List) -> anyhow::Result<Page> {
        let objects = self.objects.lock().unwrap();
        let after = list.cursor.clone().or(list.start_after.clone()).unwrap_or_default();
        Ok(Page {
            objects: objects
                .range(after..)
                .filter(|(k, _)| k.starts_with(&list.prefix) && Some(*k) != list.cursor.as_ref().or(list.start_after.as_ref()))
                .map(|(key, (b, e))| Listed { key: key.clone(), etag: e.to_string(), size: b.len() as u64 })
                .collect(),
            ..Page::default()
        })
    }

    fn remove(&self, key: &str) -> anyhow::Result<()> {
        self.objects.lock().unwrap().remove(key);
        Ok(())
    }
}

/// What's loaded: each app's manifest and its migrations.
struct App {
    described: Value,
    migrations: Vec<String>,
}

/// `runtime` is the checkout's `core/runtime`: this binary is kept for every worktree built from the same, so the folder it was built in may be gone.
fn build(runtime: PathBuf, folder: &Path, app: &str, archive: &Path) -> anyhow::Result<()> {
    let tools = Tools { bun: "bun".into(), ui: runtime.join("../ui"), runtime };
    // The bundler's and the screens' lister's packages, as a server's build has them; no page is built.
    for dir in [tools.runtime.join("bundle"), tools.runtime.join("check")] {
        if !dir.join("node_modules").is_dir() {
            anyhow::ensure!(std::process::Command::new("bun").args(["install", "--frozen-lockfile"]).current_dir(&dir).status()?.success(), "bun install in {}", dir.display());
        }
    }
    let work = std::env::temp_dir().join(format!("explore-build-{}", std::process::id()));
    // Images is beside the app, in the same `apps/`, its code where the app's is.
    let apps = if folder.ends_with("v8") { folder.join("../..") } else { folder.join("..") };
    let images = runtime::apps::code(&apps.join("images"));
    let built = bundle(&tools, folder, images.as_deref(), "explore", app, &work);
    let _ = std::fs::remove_dir_all(&work);
    std::fs::write(archive, built?.archive()?)?;
    Ok(())
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("build") {
        return build(PathBuf::from(&args[2]), Path::new(&args[3]), &args[4], Path::new(&args[5]));
    }
    // One blocking thread, so ops that run there (WebCrypto's) finish in the order they were asked, and every run of
    // the same choices is the same.
    tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(1).build()?.block_on(serve())
}

async fn serve() -> anyhow::Result<()> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines() {
            let Ok(line) = line else { break };
            if let Ok(v) = serde_json::from_str(&line) {
                let _ = tx.send(v);
            }
        }
    });
    // Each run's databases, in memory where the machine has a tmpfs for it (Linux's `/dev/shm`): SQLite's syncs to a
    // disk took most of a run's time.
    let shm = Path::new("/dev/shm");
    let folder = if shm.is_dir() { shm.to_path_buf() } else { std::env::temp_dir() }.join(format!("explore-{}", std::process::id()));
    // Gone however this ends, a panic among them: one writing to the model checker after it has gone.
    struct Gone(std::path::PathBuf);
    impl Drop for Gone {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _gone = Gone(folder.clone());
    let local = tokio::task::LocalSet::new();
    let ran = local
        .run_until(async {
            let checker = Rc::new(Checker {
                host: RefCell::new(None),
                next: Cell::new(0),
                asked: RefCell::default(),
                now: Cell::new(0),
                random: Cell::new(0),
                environment: RefCell::default(),
                started: RefCell::default(),
            });
            let actors = |run: u64| {
                let at = folder.join(run.to_string());
                let _ = std::fs::remove_dir_all(folder.join((run.saturating_sub(1)).to_string()));
                Arc::new(ActorHost::new("explore", at, Arc::new(Memory::default())))
            };
            let mut run = 0;
            let mut e = Engine::new(Options {
                actors: Some(actors(run)),
                platform: Some(Arc::new(NoServer)),
                pool: Some(runtime::pool::Pool::start(1, std::time::Duration::from_millis(50))),
                address: Some("https://one.example".into()),
                key: Some("explore".into()),
                ..Options::default()
            })?;
            e.host.borrow_mut().answers = Some(checker.clone());
            *checker.host.borrow_mut() = Some(e.host.clone());
            let mut apps: HashMap<String, App> = HashMap::new();
            // The last command read, and whether it's been said idle since.
            let (mut seq, mut told) = (0u64, true);
            // Whether the last turn was quiet.
            let mut calm = false;
            // Calls under way, each said as it answers, before `idle`.
            let mut calls: Vec<(u64, oneshot::Receiver<Result<Vec<u8>, String>>)> = vec![];
            loop {
                let cmd = tokio::select! {
                    biased;
                    // One command at a time, each run until it waits on the model checker, so two calls asked at
                    // once start in the order they were, every run.
                    c = rx.recv(), if told => match c { Some(c) => c, None => return Ok(()) },
                    r = std::future::poll_fn(|cx| loop {
                        let r = e.turn(cx, 256);
                        for o in std::mem::take(&mut e.outgoing) {
                            let task = e.task();
                            let what = What::Message { actor: o.to.clone(), method: o.method };
                            let inv = Invocation { app: o.to.app, what, args: o.args, subject: o.subject, caller: o.caller, json: false, reply: Some(o.answer), guard: o.guard };
                            e.submit(task, inv);
                            cx.waker().wake_by_ref();
                        }
                        calls.retain_mut(|(id, answer)| {
                            let value = match answer.try_recv() {
                                Err(oneshot::error::TryRecvError::Empty) => return true,
                                Ok(Ok(b)) => Ok(serde_json::from_slice::<Value>(&b).unwrap_or_default()),
                                Ok(Err(e)) => Err(serde_json::from_str::<Value>(&e).unwrap_or(json!({ "message": e }))),
                                Err(_) => Err(json!({ "message": "the run ended" })),
                            };
                            say(match value {
                                Ok(v) => json!({ "answer": { "id": id, "ok": true, "value": v } }),
                                Err(v) => json!({ "answer": { "id": id, "ok": false, "value": v } }),
                            });
                            false
                        });
                        // Quiet after a turn that was quiet too: what its continuations started (an op, a binding) is
                        // under way by now.
                        let quiet = r.is_ok() && e.quiet() && e.host.borrow().asked.len() == checker.waiting();
                        let was = std::mem::replace(&mut calm, quiet);
                        match r {
                            Err(err) => break std::task::Poll::Ready(Err(err)),
                            Ok(_) if quiet && !was => continue,
                            Ok(_) if quiet && !told => break std::task::Poll::Ready(Ok(())),
                            // Bindings asked as the event loop ran aren't polled yet, so nothing would wake this as they
                            // answer: another turn polls them, as a node's thread does.
                            Ok(_) if !e.host.borrow().sched.queue.is_empty() || !e.host.borrow().inflight.is_empty() => {
                                cx.waker().wake_by_ref();
                                break std::task::Poll::Pending
                            }
                            Ok(_) => break std::task::Poll::Pending,
                        }
                    }) => {
                        r?;
                        told = true;
                        say(json!({ "idle": seq }));
                        continue;
                    }
                };
                if let Some(n) = cmd["seq"].as_u64() {
                    (seq, told, calm) = (n, false, false);
                }
                if let Some(now) = cmd["now"].as_u64() {
                    checker.now.set(now);
                }
                if let Some(l) = cmd.get("load") {
                    let app = l["app"].as_str().unwrap_or_default().to_string();
                    let loaded = std::fs::read(l["archive"].as_str().unwrap_or_default())
                        .map_err(anyhow::Error::from)
                        .and_then(|zip| Built::open(&app, "explore", &zip, PathBuf::new()))
                        .and_then(|built| e.load(&app, &built.files, &built.entry))
                        .and_then(|code| e.describe(code));
                    match loaded.and_then(|d| Ok(serde_json::from_str::<Value>(&d)?)) {
                        Ok(described) => {
                            let migrations = runtime::bindings::DatabaseOf::of(&described["app"]).map(|d| d.migrations).unwrap_or_default();
                            say(json!({ "loaded": app, "described": described }));
                            apps.insert(app, App { described, migrations });
                        }
                        Err(err) => say(json!({ "loaded": app, "error": format!("{err:#}") })),
                    }
                } else if let Some(r) = cmd.get("reset") {
                    e.reset()?;
                    calls.clear();
                    checker.asked.borrow_mut().clear();
                    checker.started.borrow_mut().clear();
                    checker.random.set(r["seed"].as_u64().unwrap_or(0));
                    *checker.environment.borrow_mut() = r["environment"].as_object().cloned().unwrap_or_default();
                    run += 1;
                    e.host.borrow_mut().actors = Some(actors(run));
                } else if let Some(c) = cmd.get("call") {
                    let id = c["id"].as_u64().unwrap_or_default();
                    let task = e.task();
                    let (reply, answer) = oneshot::channel();
                    let what = match c.get("actor") {
                        Some(a) => What::Message {
                            actor: ActorKey { app: c["app"].as_str().unwrap_or_default().into(), class: a["class"].as_str().unwrap_or_default().into(), name: a["name"].as_str().unwrap_or_default().into() },
                            method: c["function"].as_str().unwrap_or_default().into(),
                        },
                        None => What::Call { function: c["function"].as_str().unwrap_or_default().into() },
                    };
                    let mut inv = Invocation::json(c["app"].as_str().unwrap_or_default(), what, &c["args"], c["subject"].as_str(), reply);
                    inv.caller = c.get("caller").filter(|c| !c.is_null()).map(Value::to_string);
                    checker.started.borrow_mut().insert(task, id);
                    e.submit(task, inv);
                    calls.push((id, answer));
                } else if let Some(a) = cmd.get("alarm") {
                    // As a server rings a database's alarm (`serve::timer`): cleared where it's due, then its Actor's `alarm()`.
                    let id = a["id"].as_u64().unwrap_or_default();
                    let app = a["app"].as_str().unwrap_or_default();
                    let key = ActorId::new(app, a["key"].as_str().unwrap_or_default());
                    let actors = e.host.borrow().actors.clone().expect("actors");
                    let mut due = None;
                    let rang = actors.alarm(&key, &Codec::Plain, checker.now.get() as i64, |at| {
                        due = Some(at);
                        Ok(())
                    });
                    let class = apps.get(app).and_then(|a| a.described["app"]["database"].as_str().map(String::from));
                    match (rang, due, class) {
                        (Err(err), ..) => say(json!({ "answer": { "id": id, "ok": false, "value": { "message": err.to_string() } } })),
                        (Ok(()), Some(_), Some(class)) => {
                            let task = e.task();
                            let (reply, answer) = oneshot::channel();
                            let actor = ActorKey { app: app.into(), class, name: key.key.clone() };
                            let inv = Invocation::json(app, What::Message { actor, method: "alarm".into() }, &json!([]), Some(&key.key), reply);
                            checker.started.borrow_mut().insert(task, id);
                            e.submit(task, inv);
                            calls.push((id, answer));
                        }
                        _ => say(json!({ "answer": { "id": id, "ok": true, "value": { "rang": false } } })),
                    }
                } else if let Some(q) = cmd.get("sql") {
                    // A look at, or a write to, a database outside any call: the scenario's own.
                    let id = q["id"].as_u64().unwrap_or_default();
                    let app = q["app"].as_str().unwrap_or_default();
                    let schema: Vec<String> = apps.get(app).map(|a| a.migrations.clone()).unwrap_or_default();
                    let schema: Vec<&str> = schema.iter().map(String::as_str).collect();
                    let actors = e.host.borrow().actors.clone().expect("actors");
                    let (sql, params) = (q["sql"].as_str().unwrap_or_default(), q["params"].as_array().cloned().unwrap_or_default());
                    let r = actors.call(&ActorId::new(app, q["key"].as_str().unwrap_or_default()), &Codec::Plain, &schema, Seen::Any, |tx| {
                        let rows = tx.exec(sql, &params, false)?;
                        let alarm = tx.get_alarm()?;
                        Ok(json!({ "rows": rows, "alarm": alarm }))
                    });
                    say(json!({ "answer": match r {
                        Ok((v, _)) => json!({ "id": id, "ok": true, "value": v }),
                        Err(err) => json!({ "id": id, "ok": false, "value": { "message": err.to_string() } }),
                    } }));
                } else if let Some(g) = cmd.get("got") {
                    let mut got: Got = serde_json::from_value(g["got"].clone()).unwrap_or_else(|e| Got::Failed(e.to_string()));
                    // A body given as text is kept in the host, as the server's answer would be.
                    if let Got::Value(v) = &mut got
                        && let Some(body) = v.get("body").and_then(Value::as_str).map(String::from)
                    {
                        let task = g["task"].as_u64().unwrap_or_default();
                        v["blob"] = json!(e.host.borrow().blobs.put(task, body.into_bytes().into()));
                        v.as_object_mut().map(|o| o.remove("body"));
                    }
                    if let Some(tx) = g["id"].as_u64().and_then(|id| checker.asked.borrow_mut().remove(&id)) {
                        let _ = tx.send(got);
                    }
                } else if let Some(task) = cmd.get("kill").and_then(Value::as_u64) {
                    e.kill(task)?;
                }
            }
        })
        .await;
    ran
}
