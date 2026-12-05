//! Cuts off JS that has used too much CPU, from a thread of its own: V8's `TerminateExecution` is the one call that's
//! safe from another thread. The limit is for a hog, so what it counts is the isolate thread's own CPU time, which a
//! busy machine doesn't lengthen. Entering and leaving JS costs a clock read and two atomic stores; the watchdog
//! looks every quarter of the cut-off, so a step is cut off between 1 and 1.25 times it.
use deno_core::v8;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

struct Shared {
    /// When JS was entered, in ns of the isolate thread's CPU time, plus one; 0 while no JS runs.
    since: AtomicU64,
    fired: AtomicBool,
    stop: AtomicBool,
    /// The CPU clock of the thread that made the watchdog, readable from any thread (Linux).
    #[cfg(target_os = "linux")]
    clock: libc::clockid_t,
    #[cfg(not(target_os = "linux"))]
    origin: std::time::Instant,
}

impl Shared {
    /// The isolate thread's CPU time in ns, plus one. Elsewhere than Linux, where there's no clock of another thread
    /// to read, the time that has passed.
    fn now(&self) -> u64 {
        #[cfg(target_os = "linux")]
        {
            let mut t = libc::timespec { tv_sec: 0, tv_nsec: 0 };
            // SAFETY: `t` is a timespec and `clock` the id of a thread's CPU clock.
            unsafe { libc::clock_gettime(self.clock, &mut t) };
            t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64 + 1
        }
        #[cfg(not(target_os = "linux"))]
        {
            self.origin.elapsed().as_nanos() as u64 + 1
        }
    }
}

pub struct Watchdog {
    shared: Arc<Shared>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Watchdog {
    pub fn start(isolate: v8::IsolateHandle, cut_off: Duration) -> Self {
        #[cfg(target_os = "linux")]
        let clock = {
            let mut clock = 0;
            // SAFETY: the calling thread's own id, and somewhere to put its CPU clock's.
            unsafe { libc::pthread_getcpuclockid(libc::pthread_self(), &mut clock) };
            clock
        };
        let shared = Arc::new(Shared {
            since: 0.into(),
            fired: false.into(),
            stop: false.into(),
            #[cfg(target_os = "linux")]
            clock,
            #[cfg(not(target_os = "linux"))]
            origin: std::time::Instant::now(),
        });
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
                    let now = watching.now();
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
        self.shared.since.store(self.shared.now(), Ordering::Release);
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
        (since != 0).then(|| Paused { shared: self.0.clone(), since, at: self.0.now() })
    }
}

pub struct Paused {
    shared: Arc<Shared>,
    since: u64,
    at: u64,
}

impl Drop for Paused {
    fn drop(&mut self) {
        let host = self.shared.now().saturating_sub(self.at);
        self.shared.since.store(self.since + host, Ordering::Release);
    }
}
