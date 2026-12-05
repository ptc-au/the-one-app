//! A machine's runtime: a thread per core, each with its own isolate and its own queue of tasks, as the BEAM has a
//! scheduler per core. A call goes to the thread with the fewest tasks; a message to an actor goes to the one thread
//! its name falls on, where its instance lives. Heavy pure work goes to the pool's workers, off these threads. An
//! isolate that reaches its heap limit is made again where it was.
use crate::engine::{ActorKey, Engine, Invocation, Options, What};
use crate::pool::Pool;
use crate::scheduler::Task;
use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use tokio::sync::{mpsc, oneshot};

pub enum Command {
    Load {
        app: String,
        files: Arc<BTreeMap<String, Vec<u8>>>,
        entry: String,
        /// Its manifest, tools and triggers, as JSON (`Engine::describe`).
        done: oneshot::Sender<anyhow::Result<String>>,
    },
    Submit {
        task: Task,
        inv: Invocation,
    },
    Kill(Task),
    /// The isolate's V8 heap statistics: used and total bytes.
    Heap(oneshot::Sender<(usize, usize)>),
    Stop,
}

struct Thread {
    tx: mpsc::UnboundedSender<Command>,
    /// How many tasks it has, queued or running.
    load: Arc<AtomicUsize>,
    join: Option<std::thread::JoinHandle<()>>,
}

pub struct Node {
    threads: Vec<Thread>,
    tasks: Arc<AtomicU64>,
    pub pool: Arc<Pool>,
}

/// A call's or message's answer, as JSON.
pub type Answer = Result<serde_json::Value, String>;

fn actor_thread(key: &ActorKey, threads: usize) -> usize {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut h);
    (h.finish() % threads as u64) as usize
}

impl Node {
    /// `threads` scheduler threads and `workers` pool workers, each isolate made with `options`.
    pub fn start(threads: usize, workers: usize, options: Options) -> Node {
        let tasks = options.tasks.clone();
        let pool = Pool::start(workers, options.cut_off * 100);
        let options = Options { pool: Some(pool.clone()), ..options };
        let (txs, rxs): (Vec<_>, Vec<_>) = (0..threads).map(|_| mpsc::unbounded_channel()).unzip();
        let threads = rxs
            .into_iter()
            .enumerate()
            .map(|(i, rx)| {
                let load = Arc::new(AtomicUsize::new(0));
                let (txs2, load2, options) = (txs.clone(), load.clone(), options.clone());
                let join = std::thread::Builder::new()
                    .name(format!("runtime-{i}"))
                    .spawn(move || {
                        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
                        rt.block_on(run(i, rx, txs2, load2, options));
                    })
                    .expect("a thread starts");
                Thread { tx: txs[i].clone(), load, join: Some(join) }
            })
            .collect();
        Node { threads, tasks, pool }
    }

    /// Loads an app's version on every thread: its manifest, tools and triggers, as JSON.
    pub async fn load(&self, app: &str, files: BTreeMap<String, Vec<u8>>, entry: &str) -> anyhow::Result<String> {
        let files = Arc::new(files);
        let mut described = String::new();
        for t in &self.threads {
            let (done, wait) = oneshot::channel();
            let _ = t.tx.send(Command::Load { app: app.into(), files: files.clone(), entry: entry.into(), done });
            described = wait.await??;
        }
        Ok(described)
    }

    fn submit(
        &self,
        thread: usize,
        what: What,
        app: &str,
        args: &serde_json::Value,
        subject: Option<&str>,
        caller: Option<&serde_json::Value>,
    ) -> (Task, impl Future<Output = Answer> + use<>) {
        let task = self.tasks.fetch_add(1, Ordering::Relaxed);
        let (reply, wait) = oneshot::channel();
        self.threads[thread].load.fetch_add(1, Ordering::Relaxed);
        let mut inv = Invocation::json(app, what, args, subject, reply);
        inv.caller = caller.map(|c| c.to_string());
        let _ = self.threads[thread].tx.send(Command::Submit { task, inv });
        let answer = async move {
            let bytes = wait.await.map_err(|_| "its thread stopped".to_string())??;
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())
        };
        (task, answer)
    }

    /// Calls a query or mutation on the thread with the fewest tasks: its id, to kill it by, and its answer.
    pub fn call(
        &self,
        app: &str,
        function: &str,
        args: &serde_json::Value,
        subject: Option<&str>,
    ) -> (Task, impl Future<Output = Answer> + use<>) {
        self.call_as(app, function, args, subject, None)
    }

    /// `call`, with who made it (`one.d.ts`'s `Caller`) for `ctx.caller`.
    pub fn call_as(
        &self,
        app: &str,
        function: &str,
        args: &serde_json::Value,
        subject: Option<&str>,
        caller: Option<&serde_json::Value>,
    ) -> (Task, impl Future<Output = Answer> + use<>) {
        let thread = (0..self.threads.len()).min_by_key(|&t| self.threads[t].load.load(Ordering::Relaxed)).unwrap_or(0);
        self.submit(thread, What::Call { function: function.into() }, app, args, subject, caller)
    }

    /// Calls an actor's method, with its arguments as a JSON array, on the thread its instance lives on, for `subject`.
    pub fn message(
        &self,
        actor: ActorKey,
        method: &str,
        args: &serde_json::Value,
        subject: Option<&str>,
    ) -> (Task, impl Future<Output = Answer> + use<>) {
        let thread = actor_thread(&actor, self.threads.len());
        let app = actor.app.clone();
        self.submit(thread, What::Message { actor, method: method.into() }, &app, args, subject, None)
    }

    /// Kills a task wherever it is: every binding it waits on aborted, and its caller told.
    pub fn kill(&self, task: Task) {
        for t in &self.threads {
            let _ = t.tx.send(Command::Kill(task));
        }
    }

    /// Each thread's isolate's heap: used and total bytes.
    pub async fn heaps(&self) -> Vec<(usize, usize)> {
        let mut out = vec![];
        for t in &self.threads {
            let (tx, rx) = oneshot::channel();
            let _ = t.tx.send(Command::Heap(tx));
            out.push(rx.await.unwrap_or_default());
        }
        out
    }
}

impl Drop for Node {
    fn drop(&mut self) {
        for t in &self.threads {
            let _ = t.tx.send(Command::Stop);
        }
        for t in &mut self.threads {
            if let Some(j) = t.join.take() {
                let _ = j.join();
            }
        }
    }
}

async fn run(
    me: usize,
    mut rx: mpsc::UnboundedReceiver<Command>,
    txs: Vec<mpsc::UnboundedSender<Command>>,
    load: Arc<AtomicUsize>,
    options: Options,
) {
    if let Some(observe) = &options.observe {
        observe.thread_started();
    }
    let mut e = Engine::new(options.clone()).expect("an isolate starts");
    loop {
        let r = tokio::select! {
            biased;
            c = rx.recv() => match c {
                None | Some(Command::Stop) => return,
                Some(Command::Load { app, files, entry, done }) => {
                    let r = e.load_shared(&app, files, &entry).and_then(|code| e.describe(code));
                    let oom = r.as_ref().is_err_and(|err| err.is::<crate::engine::OutOfMemory>());
                    let _ = done.send(r);
                    if oom { Err(crate::engine::OutOfMemory.into()) } else { Ok(()) }
                }
                Some(Command::Submit { task, inv }) => {
                    e.submit(task, inv);
                    Ok(())
                }
                Some(Command::Kill(task)) => e.kill(task),
                Some(Command::Heap(tx)) => {
                    let h = e.heap();
                    let _ = tx.send((h.used_heap_size(), h.total_heap_size()));
                    Ok(())
                }
            },
            r = std::future::poll_fn(|cx| match e.turn(cx, 256) {
                Err(err) => std::task::Poll::Ready(Err(err)),
                // Bindings asked as the event loop ran aren't polled yet, so nothing would wake this thread as they
                // answer: another turn polls them.
                Ok(_) if !e.host.borrow().sched.queue.is_empty() || !e.outgoing.is_empty() || !e.host.borrow().inflight.is_empty() => {
                    std::task::Poll::Ready(Ok(()))
                }
                Ok(_) => std::task::Poll::Pending,
            }) => r,
        };
        match r {
            Err(err) if err.is::<crate::engine::OutOfMemory>() => {
                eprintln!("runtime-{me}: {err}; making it again");
                e = e.restart().expect("an isolate starts again");
            }
            Err(err) => eprintln!("runtime-{me}: {err}"),
            Ok(()) => {}
        }
        for o in std::mem::take(&mut e.outgoing) {
            let thread = actor_thread(&o.to, txs.len());
            let task = options.tasks.fetch_add(1, Ordering::Relaxed);
            let inv = Invocation {
                app: o.to.app.clone(),
                what: What::Message { actor: o.to, method: o.method },
                args: o.args,
                subject: o.subject,
                caller: o.caller,
                json: false,
                reply: Some(o.answer),
                guard: o.guard,
            };
            let _ = txs[thread].send(Command::Submit { task, inv });
        }
        load.store(e.pending(), Ordering::Relaxed);
    }
}
