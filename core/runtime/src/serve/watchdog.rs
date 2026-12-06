//! systemd restarts a server whose isolates stop answering (`WatchdogSec` in its unit, `core/client/src/system.rs`):
//! every half of the watchdog's time (`WATCHDOG_USEC`, as `sd_watchdog_enabled(3)` has it) it asks its async runtime
//! to ask each of its isolates' threads, which every call goes through, from a thread of its own, so a runtime that's
//! stuck is found too, and tells systemd it's well (`WATCHDOG=1`) once they've all answered. One that's stuck tells it
//! nothing, and systemd restarts it. Where no system watches it, as in the network's Cloudflare server's container, it
//! asks nothing.
//!
//! PTC's systems server answered pings for hours while every process that signed a request waited on one another
//! (30 Nov): what said it was here then touched none of what calls need.
use super::Server;
use std::sync::Arc;
use std::time::Duration;

/// Starts telling systemd `server` is well, where systemd watches it.
pub fn start(server: Arc<Server>) {
    let Some(every) = std::env::var("WATCHDOG_USEC").ok().and_then(|usec| usec.parse().ok()).map(|usec| Duration::from_micros(usec) / 2) else {
        return;
    };
    std::thread::Builder::new()
        .name("watchdog".into())
        .spawn(move || {
            loop {
                std::thread::sleep(every);
                let (tx, rx) = std::sync::mpsc::channel();
                let asked = server.clone();
                server.rt.spawn(async move {
                    asked.node.heaps().await;
                    let _ = tx.send(());
                });
                // It ends where the runtime does, as the server stops.
                if rx.recv().is_err() {
                    return;
                }
                if let Err(why) = sd_notify::notify(&[sd_notify::NotifyState::Watchdog]) {
                    eprintln!("Couldn't tell systemd this server is well: {why}");
                }
            }
        })
        .expect("a thread starts");
}
