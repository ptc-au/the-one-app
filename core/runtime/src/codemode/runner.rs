//! A code mode script's runner: OpenCode's interpreter, bundled (`core/runtime/codemode`), in an isolate of its own on a thread of
//! its own, with nothing of the runtime's in it but a few web globals (`js/codemode.js`). It tells its host what the script
//! says: each tool call (`Said::Call`), then how it ended. `reply` answers a call, and `stop`, or dropping the runner, stops
//! it where it is, even in a loop that never waits, which then says nothing more. Its heap is limited.
use deno_core::{JsRuntime, OpState, PollEventLoopOptions, RuntimeOptions, op2, v8};
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

/// What the sandbox's heap may hold: a script's data is a tool's answers, which a run keeps to 60 KB of what it gives back.
const HEAP: usize = 256 << 20;
const OUT_OF_MEMORY: &str = "OutOfMemory: the script held more than its 256 MB.";

#[derive(Debug, PartialEq, Eq)]
pub enum Said {
    /// A call the script made, as run.js says it (`{ call, name, input }`).
    Call(String),
    Done(bool, String),
    /// It couldn't finish, and why.
    Exit(String),
}

struct Host {
    said: mpsc::UnboundedSender<Said>,
    logged: Vec<String>,
    done: Option<(bool, String)>,
    ended: Option<tokio::sync::oneshot::Sender<()>>,
}

type Shared = Rc<RefCell<Host>>;

#[op2(fast)]
fn op_codemode_say(state: &mut OpState, #[string] line: String) {
    let _ = state.borrow::<Shared>().borrow().said.send(Said::Call(line));
}

#[op2(fast)]
fn op_codemode_log(state: &mut OpState, #[string] line: String) {
    state.borrow::<Shared>().borrow_mut().logged.push(line);
}

#[op2(fast)]
fn op_codemode_done(state: &mut OpState, ok: bool, #[string] text: String) {
    let host = state.borrow::<Shared>().clone();
    let mut host = host.borrow_mut();
    host.done = Some((ok, text));
    if let Some(ended) = host.ended.take() {
        let _ = ended.send(());
    }
}

#[op2(async(lazy), fast)]
async fn op_codemode_sleep(#[number] ms: u64) {
    // A timer of no time is the next turn of the loop, not the clock's next millisecond.
    if ms == 0 {
        tokio::task::yield_now().await;
    } else {
        tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
    }
}

deno_core::extension!(
    codemode,
    deps = [deno_web, deno_crypto],
    ops = [op_codemode_say, op_codemode_log, op_codemode_done, op_codemode_sleep],
    esm_entry_point = "ext:codemode/codemode.js",
    esm = [dir "js", "codemode.js"],
);

/// A run, as its host holds it. Dropped, it stops.
pub struct Runner {
    replies: Mutex<Option<mpsc::UnboundedSender<String>>>,
    stop: Arc<StopFlag>,
}

#[derive(Default)]
struct StopFlag {
    stopped: std::sync::atomic::AtomicBool,
    handle: Mutex<Option<v8::IsolateHandle>>,
    /// Told when it's stopped, or out of memory, for a loop waiting on an answer.
    woken: tokio::sync::Notify,
}

impl StopFlag {
    fn stop(&self) {
        self.stopped.store(true, std::sync::atomic::Ordering::Release);
        if let Some(handle) = self.handle.lock().unwrap().as_ref() {
            handle.terminate_execution();
        }
        self.woken.notify_one();
    }
}

impl Drop for Runner {
    fn drop(&mut self) {
        self.stop.stop();
    }
}

impl Runner {
    /// Starts `script`, the JSON run.js's `run` is given, with the interpreter's `bundle`, telling `said` what it says.
    pub fn start(bundle: &'static str, script: String, said: mpsc::UnboundedSender<Said>) -> Self {
        let (replies, answers) = mpsc::unbounded_channel();
        let stop = Arc::new(StopFlag::default());
        let flag = stop.clone();
        std::thread::Builder::new()
            .name("codemode".into())
            .spawn(move || {
                let tell = said.clone();
                let ended = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(bundle, script, said, answers, &flag)));
                // Stopped, it says nothing more.
                if !flag.stopped.load(std::sync::atomic::Ordering::Acquire) {
                    let _ = tell.send(ended.unwrap_or_else(|_| Said::Exit("The interpreter panicked.".into())));
                }
            })
            .expect("a thread for a code mode run");
        Self { replies: Mutex::new(Some(replies)), stop }
    }

    /// Answers a call the script made, as run.js's `reply` takes it.
    pub fn reply(&self, line: String) {
        if let Some(replies) = self.replies.lock().unwrap().as_ref() {
            let _ = replies.send(line);
        }
    }

    /// Stops it where it is, which then says nothing more.
    pub fn stop(&self) {
        self.stop.stop();
        self.replies.lock().unwrap().take();
    }
}

fn run(bundle: &'static str, script: String, said: mpsc::UnboundedSender<Said>, mut answers: mpsc::UnboundedReceiver<String>, flag: &Arc<StopFlag>) -> Said {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    rt.block_on(async {
        let mut js = JsRuntime::new(RuntimeOptions {
            extensions: vec![
                crate::engine::embedded(deno_webidl::deno_webidl::init()),
                crate::engine::embedded(deno_web::deno_web::init(Arc::new(deno_web::BlobStore::default()), None, Default::default(), Default::default())),
                crate::engine::embedded(deno_crypto::deno_crypto::init(None)),
                crate::engine::embedded(codemode::init()),
            ],
            create_params: Some(v8::CreateParams::default().heap_limits(0, HEAP)),
            ..Default::default()
        });
        let (ended, finished) = tokio::sync::oneshot::channel();
        let host: Shared = Rc::new(RefCell::new(Host { said, logged: vec![], done: None, ended: Some(ended) }));
        js.op_state().borrow_mut().put::<Shared>(host.clone());
        let handle = js.v8_isolate().thread_safe_handle();
        *flag.handle.lock().unwrap() = Some(handle.clone());
        // Stopped before it began: nothing to run.
        if flag.stopped.load(std::sync::atomic::Ordering::Acquire) {
            return Said::Exit("It was stopped.".into());
        }
        let out = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (o, h, woken) = (out.clone(), handle, flag.clone());
        js.add_near_heap_limit_callback(move |current, _| {
            o.store(true, std::sync::atomic::Ordering::Release);
            h.terminate_execution();
            woken.woken.notify_one();
            current + (64 << 20)
        });
        let failed = |why: String| {
            let host = host.borrow();
            if out.load(std::sync::atomic::Ordering::Acquire) {
                return Said::Done(false, OUT_OF_MEMORY.into());
            }
            Said::Exit(format!("{why}{}", host.logged.iter().map(|line| format!("\n{line}")).collect::<String>()))
        };
        if let Err(e) = js.execute_script("run.js", bundle) {
            return failed(e.to_string());
        }
        let started = js.execute_script("<execute>", format!("globalThis.execute({})", serde_json::to_string(&script).unwrap()));
        if let Err(e) = started {
            return failed(e.to_string());
        }
        tokio::pin!(finished);
        // Nothing is left to run but what an answer brings: the script waits on a call.
        let mut idle = false;
        loop {
            tokio::select! {
                biased;
                _ = flag.woken.notified() => {
                    return if out.load(std::sync::atomic::Ordering::Acquire) { Said::Done(false, OUT_OF_MEMORY.into()) } else { Said::Exit("It was stopped.".into()) };
                }
                _ = &mut finished => {
                    let (ok, text) = host.borrow_mut().done.take().unwrap_or_default();
                    return if !ok && out.load(std::sync::atomic::Ordering::Acquire) { Said::Done(false, OUT_OF_MEMORY.into()) } else { Said::Done(ok, text) };
                }
                line = answers.recv() => match line {
                    Some(line) => {
                        let called = js.execute_script("<reply>", format!("globalThis.reply({})", serde_json::to_string(&line).unwrap()));
                        if let Err(e) = called {
                            return failed(e.to_string());
                        }
                        idle = false;
                    }
                    None => return Said::Exit("It was stopped.".into()),
                },
                polled = std::future::poll_fn(|cx| js.poll_event_loop(cx, PollEventLoopOptions::default())), if !idle => {
                    if flag.stopped.load(std::sync::atomic::Ordering::Acquire) {
                        return Said::Exit("It was stopped.".into());
                    }
                    match polled {
                        Err(e) => return failed(e.to_string()),
                        Ok(()) => idle = true,
                    }
                }
            }
        }
    })
}
