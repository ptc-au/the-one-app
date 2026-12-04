//! A machine's runtime: a thread per core, each with its own isolate and the processes in it, as the BEAM has a
//! scheduler per core. A message to a process on another thread goes to that thread. A thread with more ready
//! processes than it can run hands some, between their steps, to a thread with none: their state as structured-clone
//! bytes and their mail, so a thread stalled by a slow step (until it's cut off) holds up only the step it runs.
use crate::engine::{Engine, Moved, Options};
use crate::scheduler::Pid;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use tokio::sync::{mpsc, oneshot};

pub enum Command {
    Load { app: String, files: Arc<BTreeMap<String, Vec<u8>>>, entry: String, done: oneshot::Sender<anyhow::Result<()>> },
    Spawn { app: String, pid: oneshot::Sender<anyhow::Result<Pid>> },
    Deliver { to: Pid, msg: Vec<u8> },
    Message { json: serde_json::Value, bytes: oneshot::Sender<Vec<u8>> },
    Adopt(Moved),
    Kill(Pid),
    /// What steps sent to pid 0 so far, as JSON.
    Outside { got: oneshot::Sender<Vec<serde_json::Value>> },
    Stop,
}

struct Thread {
    tx: mpsc::UnboundedSender<Command>,
    /// How many processes moved to it.
    adopted: Arc<AtomicUsize>,
    join: Option<std::thread::JoinHandle<()>>,
}

pub struct Node {
    threads: Vec<Thread>,
    /// The thread each process is on.
    where_: Arc<RwLock<HashMap<Pid, usize>>>,
}

/// When a thread hands processes to others: once it has more ready than this.
const CROWDED: usize = 32;

impl Node {
    pub fn start(threads: usize, options: impl Fn() -> Options + Send + Sync + 'static) -> Node {
        let options = Arc::new(options);
        let where_: Arc<RwLock<HashMap<Pid, usize>>> = Arc::default();
        let pids = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let table: Arc<crate::needs::Table> = Arc::default();
        let mut txs = vec![];
        let mut rxs = vec![];
        for _ in 0..threads {
            let (tx, rx) = mpsc::unbounded_channel();
            txs.push(tx);
            rxs.push(rx);
        }
        let readies: Vec<Arc<AtomicUsize>> = (0..threads).map(|_| Arc::default()).collect();
        let adopteds: Vec<Arc<AtomicUsize>> = (0..threads).map(|_| Arc::default()).collect();
        let mut out = vec![];
        for (i, rx) in rxs.into_iter().enumerate() {
            let tx = txs[i].clone();
            let (txs, readies, where_, options, pids, adopted) = (txs.clone(), readies.clone(), where_.clone(), options.clone(), pids.clone(), adopteds[i].clone());
            let table = table.clone();
            let join = std::thread::Builder::new()
                .name(format!("runtime-{i}"))
                .spawn(move || {
                    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
                    rt.block_on(run(i, rx, txs, readies, adopted, where_, Options { pids, table, ..options() }));
                })
                .expect("a thread starts");
            out.push(Thread { tx, adopted: adopteds[i].clone(), join: Some(join) });
        }
        Node { threads: out, where_ }
    }

    /// Loads an app's version on every thread.
    pub async fn load(&self, app: &str, files: BTreeMap<String, Vec<u8>>, entry: &str) -> anyhow::Result<()> {
        let files = Arc::new(files);
        for t in &self.threads {
            let (done, wait) = oneshot::channel();
            let _ = t.tx.send(Command::Load { app: app.into(), files: files.clone(), entry: entry.into(), done });
            wait.await??;
        }
        Ok(())
    }

    pub async fn spawn(&self, app: &str, thread: usize) -> anyhow::Result<Pid> {
        let (pid, wait) = oneshot::channel();
        let _ = self.threads[thread].tx.send(Command::Spawn { app: app.into(), pid });
        let pid = wait.await??;
        self.where_.write().unwrap().insert(pid, thread);
        Ok(pid)
    }

    pub async fn message(&self, json: serde_json::Value) -> Vec<u8> {
        let (bytes, wait) = oneshot::channel();
        let _ = self.threads[0].tx.send(Command::Message { json, bytes });
        wait.await.unwrap_or_default()
    }

    pub fn deliver(&self, to: Pid, msg: Vec<u8>) {
        let thread = self.where_.read().unwrap().get(&to).copied().unwrap_or(0);
        let _ = self.threads[thread].tx.send(Command::Deliver { to, msg });
    }

    /// Kills a process wherever it is: its step stopped, and every need it waits on.
    pub fn kill(&self, pid: Pid) {
        let thread = self.where_.read().unwrap().get(&pid).copied().unwrap_or(0);
        let _ = self.threads[thread].tx.send(Command::Kill(pid));
    }

    pub async fn outside(&self) -> Vec<serde_json::Value> {
        let mut all = vec![];
        for t in 0..self.threads.len() {
            all.extend(self.outside_of(t).await);
        }
        all
    }

    /// What steps on one thread sent to pid 0 so far.
    pub async fn outside_of(&self, thread: usize) -> Vec<serde_json::Value> {
        let Some(t) = self.threads.get(thread) else { return vec![] };
        let (got, wait) = oneshot::channel();
        let _ = t.tx.send(Command::Outside { got });
        wait.await.unwrap_or_default()
    }

    /// How many processes moved to each thread.
    pub fn adopted(&self) -> Vec<usize> {
        self.threads.iter().map(|t| t.adopted.load(Ordering::Relaxed)).collect()
    }

    pub fn thread_of(&self, pid: Pid) -> Option<usize> {
        self.where_.read().unwrap().get(&pid).copied()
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
    readies: Vec<Arc<AtomicUsize>>,
    adopted: Arc<AtomicUsize>,
    where_: Arc<RwLock<HashMap<Pid, usize>>>,
    options: Options,
) {
    let mut e = Engine::new(options).expect("an engine starts");
    let mut outside = vec![];
    // Processes that moved away, and where to, for mail that comes here after.
    let mut moved: HashMap<Pid, usize> = HashMap::new();
    loop {
        let command = tokio::select! {
            biased;
            c = rx.recv() => c,
            r = std::future::poll_fn(|cx| match e.turn(cx, 256) {
                Err(err) => std::task::Poll::Ready(Err(err)),
                Ok(_) if !e.sched.ready.is_empty() || !e.remote.is_empty() || !e.outside.is_empty() => std::task::Poll::Ready(Ok(())),
                Ok(_) => std::task::Poll::Pending,
            }) => {
                if let Err(err) = r {
                    eprintln!("runtime-{me}: {err}");
                }
                None
            }
        };
        match command {
            Some(Command::Stop) => return,
            Some(Command::Load { app, files, entry, done }) => {
                let _ = done.send(e.load(&app, &files, &entry).map(|_| ()));
            }
            Some(Command::Spawn { app, pid }) => {
                let _ = pid.send(e.spawn(&app));
            }
            Some(Command::Deliver { to, msg }) => {
                if e.sched.procs.contains_key(&to) {
                    e.deliver(to, msg);
                } else if let Some(&t) = moved.get(&to) {
                    let _ = txs[t].send(Command::Deliver { to, msg });
                }
            }
            Some(Command::Kill(pid)) => {
                if let Err(err) = e.kill(pid) {
                    eprintln!("runtime-{me}: {err}");
                }
            }
            Some(Command::Message { json, bytes }) => {
                let _ = bytes.send(e.message(&json).unwrap_or_default());
            }
            Some(Command::Adopt(m)) => {
                let pid = m.pid;
                if e.adopt(m).is_ok() {
                    adopted.fetch_add(1, Ordering::Relaxed);
                    where_.write().unwrap().insert(pid, me);
                    moved.remove(&pid);
                }
            }
            Some(Command::Outside { got }) => {
                let all: Vec<_> = std::mem::take(&mut outside).into_iter().chain(std::mem::take(&mut e.outside)).collect();
                let _ = got.send(all.iter().filter_map(|m| e.decode(m).ok()).collect());
            }
            None => {}
        }
        outside.extend(std::mem::take(&mut e.outside));
        for (to, msg) in std::mem::take(&mut e.remote) {
            let t = where_.read().unwrap().get(&to).copied().or_else(|| moved.get(&to).copied());
            if let Some(t) = t {
                let _ = txs[t].send(Command::Deliver { to, msg });
            }
        }
        readies[me].store(e.sched.ready.len(), Ordering::Relaxed);
        // Crowded, with a thread that has nothing to run: hand it half of what's ready.
        let ready = e.sched.ready.len();
        if ready > CROWDED
            && let Some(idle) = (0..readies.len()).find(|&t| t != me && readies[t].load(Ordering::Relaxed) == 0)
        {
            let pids: Vec<Pid> = e.sched.ready.iter().skip(ready / 2).copied().collect();
            for pid in pids {
                if let Ok(Some(m)) = e.leave(pid) {
                    moved.insert(pid, idle);
                    readies[idle].fetch_add(1, Ordering::Relaxed);
                    let _ = txs[idle].send(Command::Adopt(m));
                }
            }
            readies[me].store(e.sched.ready.len(), Ordering::Relaxed);
        }
    }
}
