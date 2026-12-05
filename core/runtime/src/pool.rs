//! Heavy pure work, off the scheduler threads: a task hands an app's exported function and its arguments to a worker,
//! an isolate of its own on a thread of its own, and awaits its answer while its thread runs other tasks. A worker
//! loads the app's version by content, once, and may run for longer than a task's JavaScript may between awaits.
use crate::engine::{Engine, Options, Shared};
use deno_core::{OpState, op2};
use deno_error::JsErrorBox;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;
use tokio::sync::oneshot;

struct Job {
    app: String,
    files: Arc<BTreeMap<String, Vec<u8>>>,
    entry: String,
    function: String,
    args: Vec<u8>,
    answer: oneshot::Sender<Result<Vec<u8>, String>>,
}

pub struct Pool {
    jobs: Mutex<Option<mpsc::Sender<Job>>>,
    threads: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

impl Pool {
    /// `threads` workers, each cutting off a function that runs past `cut_off`.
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
                            let r = e
                                .load_shared(&job.app, job.files, &job.entry)
                                .and_then(|code| e.work(code, &job.function, job.args));
                            let r = match r {
                                Err(err) if err.is::<crate::engine::OutOfMemory>() => {
                                    e = e.restart().expect("a worker's isolate starts again");
                                    Err(err.to_string())
                                }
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

/// Runs a function the task's app exports on a worker: the binding's id; its answer comes as structured-clone bytes.
#[op2(fast)]
pub fn op_work(
    state: &mut OpState,
    #[smi] task: u32,
    #[string] function: String,
    #[buffer] args: &[u8],
) -> Result<f64, JsErrorBox> {
    let (host, pool) = (state.borrow::<Shared>().clone(), state.try_borrow::<Arc<Pool>>().cloned());
    let pool = pool.ok_or_else(|| JsErrorBox::generic("no workers here"))?;
    let (app, files, entry) = {
        let h = host.borrow();
        let code = h.tasks.get(&(task as u64)).map(|r| r.code).ok_or_else(|| JsErrorBox::generic("killed"))?;
        h.files.get(&code).cloned().ok_or_else(|| JsErrorBox::generic("its code is gone"))?
    };
    let (answer, wait) = oneshot::channel();
    let record = serde_json::json!({ "function": function });
    let job = Job { app, files, entry, function, args: args.to_vec(), answer };
    pool.jobs
        .lock()
        .unwrap()
        .as_ref()
        .ok_or_else(|| JsErrorBox::generic("the workers stopped"))?
        .send(job)
        .map_err(|_| JsErrorBox::generic("the workers stopped"))?;
    let work = async move {
        wait.await
            .map(|r| r.map(crate::engine::Got::Bytes).unwrap_or_else(crate::engine::Got::Failed))
            .unwrap_or_else(|_| crate::engine::Got::Failed("a worker stopped".into()))
    };
    crate::bindings::ask(&host, task as u64, "work", record, work)
}
