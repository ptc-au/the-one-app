//! Heavy pure work, off the scheduler threads: a task creates a Web `Worker` (`new Worker(new URL("./heavy.ts",
//! import.meta.url), { type: "module" })`) and posts a message; the worker script runs on a pool of isolates off the
//! scheduler threads and replies with `postMessage`. Killing the caller task (or calling `worker.terminate()`) cancels
//! queued jobs immediately and terminates a running worker via V8's `TerminateExecution`.
use crate::engine::{Engine, Options, Shared};
use deno_core::{OpState, op2, v8};
use deno_error::JsErrorBox;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use tokio::sync::oneshot;

enum CancelState {
    Queued,
    Running(v8::IsolateHandle),
    Done,
    Cancelled,
}

/// Race-free cancellation of one worker job: skips it if still queued, or calls `TerminateExecution` while holding the
/// state lock so termination can never leak into a later job on the same worker isolate.
struct Cancel(Mutex<CancelState>);

impl Cancel {
    fn new() -> Arc<Self> {
        Arc::new(Self(Mutex::new(CancelState::Queued)))
    }

    fn begin(&self, handle: v8::IsolateHandle) -> bool {
        let mut s = self.0.lock().unwrap();
        if matches!(*s, CancelState::Cancelled) {
            return false;
        }
        *s = CancelState::Running(handle);
        true
    }

    fn finish(&self) -> bool {
        let mut s = self.0.lock().unwrap();
        let cancelled = matches!(*s, CancelState::Cancelled);
        *s = CancelState::Done;
        cancelled
    }

    fn cancel(&self) {
        let mut s = self.0.lock().unwrap();
        match std::mem::replace(&mut *s, CancelState::Cancelled) {
            CancelState::Running(handle) => {
                handle.terminate_execution();
            }
            CancelState::Done => *s = CancelState::Done,
            CancelState::Queued | CancelState::Cancelled => {}
        }
    }
}

struct CancelOnDrop(Option<Arc<Cancel>>);

impl CancelOnDrop {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if let Some(c) = self.0.take() {
            c.cancel();
        }
    }
}

struct Job {
    app: String,
    files: Arc<BTreeMap<String, Vec<u8>>>,
    entry: String,
    data: Vec<u8>,
    cancel: Arc<Cancel>,
    answer: oneshot::Sender<Result<Vec<u8>, String>>,
}

pub struct Pool {
    jobs: Mutex<Option<mpsc::Sender<Job>>>,
    threads: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

impl Pool {
    /// `threads` workers, each cutting off a message that runs past `cut_off`.
    pub fn start(threads: usize, cut_off: Duration) -> Arc<Pool> {
        let (tx, rx) = mpsc::channel::<Job>();
        let rx = Arc::new(Mutex::new(rx));
        let threads = (0..threads)
            .map(|i| {
                let rx = rx.clone();
                std::thread::Builder::new()
                    .name(format!("worker-{i}"))
                    .spawn(move || {
                        // V8 posts its delayed tasks to the runtime its isolate was made in.
                        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
                        let _in = rt.enter();
                        let mut e =
                            Engine::new(Options { cut_off, ..Default::default() }).expect("a worker's isolate starts");
                        while let Ok(job) = rx.lock().unwrap().recv() {
                            let handle = e.isolate_handle();
                            if !job.cancel.begin(handle) {
                                let _ = job.answer.send(Err("killed".into()));
                                continue;
                            }
                            let r = e
                                .load_worker(&job.app, job.files, &job.entry)
                                .and_then(|code| e.worker_deliver(code, job.data));
                            let cancelled = job.cancel.finish();
                            if cancelled {
                                e.cancel_terminate();
                            }
                            let r = match r {
                                Err(err) if err.is::<crate::engine::OutOfMemory>() => {
                                    e = e.restart().expect("a worker's isolate starts again");
                                    Err(err.to_string())
                                }
                                _ if cancelled => Err("killed".into()),
                                r => r.map_err(|e| e.to_string()),
                            };
                            let _ = job.answer.send(r);
                        }
                    })
                    .expect("a thread starts")
            })
            .collect();
        Arc::new(Pool { jobs: Mutex::new(Some(tx)), threads: Mutex::new(threads) })
    }
}

impl Drop for Pool {
    fn drop(&mut self) {
        self.jobs.lock().unwrap().take();
        for t in self.threads.lock().unwrap().drain(..) {
            let _ = t.join();
        }
    }
}

/// Posts a message to a Web `Worker` script of the task's app on the worker pool: returns the binding id; its reply
/// comes as structured-clone bytes.
#[op2(fast)]
pub fn op_worker_post(
    state: &mut OpState,
    #[number] task: u64,
    #[string] entry: String,
    #[buffer] data: &[u8],
) -> Result<f64, JsErrorBox> {
    let (host, pool) = (state.borrow::<Shared>().clone(), state.try_borrow::<Arc<Pool>>().cloned());
    let (app, files, replaying) = {
        let h = host.borrow();
        let running = h.tasks.get(&task).ok_or_else(|| JsErrorBox::generic("killed"))?;
        let (app, files, _) = h.files.get(&running.code).cloned().ok_or_else(|| JsErrorBox::generic("its code is gone"))?;
        if !files.contains_key(&entry) {
            return Err(JsErrorBox::generic(format!("no worker script {entry}")));
        }
        (app, files, running.replay.is_some())
    };
    if !replaying && pool.is_none() {
        return Err(JsErrorBox::generic("no workers here"));
    }
    let (answer, wait) = oneshot::channel::<Result<Vec<u8>, String>>();
    let cancel = Cancel::new();
    let mut guard = CancelOnDrop(Some(cancel.clone()));
    let record = serde_json::json!({ "entry": entry });
    let work = async move {
        let got = wait
            .await
            .map(|r| r.map(crate::engine::Got::Bytes).unwrap_or_else(crate::engine::Got::Failed))
            .unwrap_or_else(|_| crate::engine::Got::Failed("a worker stopped".into()));
        guard.disarm();
        got
    };
    let id = crate::bindings::ask(&host, task, "worker", record, work)?;
    if !replaying {
        let pool = pool.unwrap();
        let job = Job { app, files, entry, data: data.to_vec(), cancel, answer };
        let sent = pool
            .jobs
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|tx| tx.send(job).is_ok());
        if !sent {
            if let Some(abort) = host.borrow_mut().aborts.remove(&(id as u64)) {
                abort.abort();
            }
            return Err(JsErrorBox::generic("the workers stopped"));
        }
    }
    Ok(id)
}

/// Cancels an in-flight worker message when `worker.terminate()` is called.
#[op2(fast)]
pub fn op_worker_cancel(state: &mut OpState, #[number] binding: u64) {
    let host = state.borrow::<Shared>().clone();
    if let Some(abort) = host.borrow_mut().aborts.remove(&binding) {
        abort.abort();
    }
}
