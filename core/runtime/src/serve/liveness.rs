//! Whether this server does real work, as a liveness probe says of a container: every `EVERY` it asks its async
//! runtime to ask each of its isolates' threads, which every call goes through, and each must answer within
//! `DEADLINE`. It asks from a thread of its own, so a runtime that's stuck is found too. The server says what it is at
//! the edge (`presence`) and takes calls through the tunnel only while that passes, so one that's stuck is gone at the
//! edge `KEEPALIVE` after it closes its WebSocket there (`presence.rs`), and isn't ready or anyone's cover in the network's
//! update until it passes again. One that fails it for `RESTART` exits, and the system starts it again: `one serve run`
//! ends as its server does, and systemd restarts its unit (`clients/cli/src/serving.rs`).
//!
//! PTC's systems server answered pings for hours while every process that signed a request waited on one another
//! (30 Nov): what said it was here then touched none of what calls need.
use super::Server;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

/// How often it looks, and how long each look has: a server says what it is every 15 s, and a busy server took 3 s at
/// most to answer a ping (PTC, 30 Nov).
pub const EVERY: Duration = Duration::from_secs(15);
pub const DEADLINE: Duration = Duration::from_secs(10);

/// How long after it last passed it still counts as passing: a look that's late counts, as the one before it passed.
pub const STALE: Duration = Duration::from_secs(25);

/// How long it fails before it exits: one that doesn't pass for five minutes isn't coming back by itself.
pub const RESTART: Duration = Duration::from_secs(5 * 60);

pub struct Liveness {
    began: Instant,
    /// When it last passed, in milliseconds since `began`.
    passed: AtomicU64,
}

/// Whether a server that last passed at `passed` passes at `now`, both since it began.
pub fn passing(passed: Duration, now: Duration) -> bool {
    now.saturating_sub(passed) < STALE
}

/// Whether a server that last passed at `passed` exits at `now`, both since it began.
pub fn exits(passed: Duration, now: Duration) -> bool {
    now.saturating_sub(passed) >= RESTART
}

impl Liveness {
    /// Starts looking at `server`, which counts as passing as it starts.
    pub fn start(server: Arc<Server>) -> Arc<Liveness> {
        let liveness = Arc::new(Liveness { began: Instant::now(), passed: AtomicU64::new(0) });
        let me = liveness.clone();
        std::thread::Builder::new()
            .name("liveness".into())
            .spawn(move || me.run(&server))
            .expect("a thread starts");
        liveness
    }

    /// Whether it passes now.
    pub fn passes(&self) -> bool {
        passing(self.passed(), self.began.elapsed())
    }

    fn passed(&self) -> Duration {
        Duration::from_millis(self.passed.load(Ordering::Relaxed))
    }

    fn run(&self, server: &Arc<Server>) {
        let mut failing = false;
        loop {
            std::thread::sleep(EVERY);
            let (tx, rx) = std::sync::mpsc::channel();
            let asked = server.clone();
            server.rt.spawn(async move {
                asked.node.heaps().await;
                let _ = tx.send(());
            });
            if rx.recv_timeout(DEADLINE).is_ok() {
                if failing {
                    eprintln!("This server passes its liveness check again, so it says it's here and takes calls");
                }
                failing = false;
                self.passed.store(self.began.elapsed().as_millis() as u64, Ordering::Relaxed);
                continue;
            }
            if !failing {
                eprintln!(
                    "This server failed its liveness check (its isolates didn't answer within {DEADLINE:?}), so it isn't here at the edge and takes no calls until it passes"
                );
            }
            failing = true;
            if exits(self.passed(), self.began.elapsed()) {
                eprintln!("This server has failed its liveness check for {RESTART:?}, so it exits and the system starts it again");
                std::process::exit(1);
            }
        }
    }
}
