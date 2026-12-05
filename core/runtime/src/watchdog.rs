//! Cuts off JS that has run too long, from a thread of its own: V8's `TerminateExecution` is the one call that's safe
//! from another thread. Entering and leaving JS costs a clock read and two atomic stores; the watchdog looks every
//! quarter of the cut-off, so a step is cut off between 1 and 1.25 times it.
use deno_core::v8;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

struct Shared {
    /// When JS was entered, in ns since `origin`, plus one; 0 while no JS runs.
    since: AtomicU64,
    fired: AtomicBool,
    stop: AtomicBool,
    origin: Instant,
}

pub struct Watchdog {
    shared: Arc<Shared>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Watchdog {
    pub fn start(isolate: v8::IsolateHandle, cut_off: Duration) -> Self {
        let shared = Arc::new(Shared { since: 0.into(), fired: false.into(), stop: false.into(), origin: Instant::now() });
        let watching = shared.clone();
        let thread = std::thread::Builder::new()
            .name("watchdog".into())
            .spawn(move || {
                let limit = cut_off.as_nanos() as u64;
                while !watching.stop.load(Ordering::Relaxed) {
                    std::thread::sleep(cut_off / 4);
                    let since = watching.since.load(Ordering::Acquire);
                    if since == 0 {
                        continue;
                    }
                    let now = watching.origin.elapsed().as_nanos() as u64 + 1;
                    if now.saturating_sub(since) >= limit
                        && watching.since.compare_exchange(since, 0, Ordering::AcqRel, Ordering::Relaxed).is_ok()
                    {
                        isolate.terminate_execution();
                        watching.fired.store(true, Ordering::Release);
                    }
                }
            })
            .expect("a thread starts");
        Self { shared, thread: Some(thread) }
    }

    pub fn enter(&self) {
        let now = self.shared.origin.elapsed().as_nanos() as u64 + 1;
        self.shared.since.store(now, Ordering::Release);
    }

    /// Leaves JS. If the watchdog claimed it first, it waits until the termination is asked for, so that cancelling
    /// it after leaves none behind for whatever JS runs next.
    pub fn leave(&self) {
        if self.shared.since.swap(0, Ordering::AcqRel) == 0 {
            while !self.shared.fired.load(Ordering::Acquire) {
                std::hint::spin_loop();
            }
        }
    }

    /// What the host's own calls from JS hold, to pause the clock while they run.
    pub fn host(&self) -> Host {
        Host(self.shared.clone())
    }

    /// Whether it cut off the JS that just returned, once.
    pub fn fired(&self) -> bool {
        self.shared.fired.swap(false, Ordering::AcqRel)
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// The clock of JS that's running, as a host call from it sees it: the time the host spends answering (opening a
/// database from the bucket) isn't JS running.
#[derive(Clone)]
pub struct Host(Arc<Shared>);

impl Host {
    /// Stops the clock until what it gives is dropped; none where the watchdog already cut the JS off.
    pub fn pause(&self) -> Option<Paused> {
        let since = self.0.since.swap(0, Ordering::AcqRel);
        (since != 0).then(|| Paused { shared: self.0.clone(), since, at: self.0.origin.elapsed().as_nanos() as u64 })
    }
}

pub struct Paused {
    shared: Arc<Shared>,
    since: u64,
    at: u64,
}

impl Drop for Paused {
    fn drop(&mut self) {
        let host = (self.shared.origin.elapsed().as_nanos() as u64).saturating_sub(self.at);
        self.shared.since.store(self.since + host, Ordering::Release);
    }
}
