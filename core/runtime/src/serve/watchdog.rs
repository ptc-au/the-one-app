//! systemd watchdog heartbeat while the server process is alive.
use super::Server;
use std::sync::Arc;
use std::time::Duration;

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
                server.rt.spawn(async move {
                    let _ = tx.send(());
                });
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
