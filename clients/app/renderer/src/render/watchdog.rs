//! The windows' thread can't go on, and whoever started the renderer is told (`when_stopped`): a call into the GPU's
//! driver that a wait of ours can't bound (taking an image to draw on, submitting, presenting, configuring or letting
//! go of a surface), watched from a thread of its own, hasn't returned in `HANG` (`renderer::HANG`), as a Surface's
//! Intel driver didn't as it failed its reset (22 Nov); or a window can't draw on the GPU made after one hung; or the
//! thread panicked, which ends it and leaves the process with no windows (a Windows VM's app, 30 Nov). With no one
//! told, the program ends, saying why, rather than showing windows that never change, or none.

use std::sync::{Mutex, OnceLock};
use std::time::Instant;

/// Why the windows' thread can't go on.
pub enum Stopped {
    /// The GPU: a call into its driver didn't return (it hung), or a window can't draw on the device made after one
    /// was lost or hung.
    Gpu(String),
    /// The windows' thread, or one it needs, panicked: the panic says why, as it's told (`Client::panics`).
    Panicked(String),
}

/// The call into the driver the windows' thread is in, and since when.
static CALLING: Mutex<Option<(&'static str, Instant)>> = Mutex::new(None);
static STOPPED: OnceLock<Box<dyn Fn(Stopped) + Send + Sync>> = OnceLock::new();

/// Has `stopped` told, once, why the windows' thread can't go on: the app tells Telemetry and starts again.
pub fn when_stopped(stopped: impl Fn(Stopped) + Send + Sync + 'static) {
    let _ = STOPPED.set(Box::new(stopped));
}

/// Tells why the windows' thread can't go on (`when_stopped`), once, from a thread of its own: not one that holds
/// what telling needs, as a thread that panicked holding a lock still holds it.
pub(crate) fn stop(stopped: Stopped) {
    static TOLD: std::sync::Once = std::sync::Once::new();
    TOLD.call_once(|| {
        let said = match &stopped {
            Stopped::Gpu(said) | Stopped::Panicked(said) => said.clone(),
        };
        log::error!("{said}");
        // The browser has no threads: its page says it, and is reloaded as its person chooses.
        #[cfg(not(target_arch = "wasm32"))]
        std::thread::spawn(move || match STOPPED.get() {
            Some(told) => told(stopped),
            None => {
                eprintln!("{said}");
                std::process::exit(3)
            }
        });
    });
}

/// A panic on the windows' thread (`native`), or on the one that tells it of the compositor's frames (`frames`, on
/// Windows), stops it (`stop`): they end with it, and nothing draws or closes the windows again. The browser's page has
/// its own hook (`web::host`).
#[cfg(not(any(target_arch = "wasm32", feature = "fake")))]
pub(crate) fn watch_panics() {
    static WATCHING: std::sync::Once = std::sync::Once::new();
    WATCHING.call_once(|| {
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |panic| {
            before(panic);
            if let Some(thread @ ("native" | "frames")) = std::thread::current().name() {
                stop(Stopped::Panicked(format!("the {thread} thread panicked: {panic}")));
            }
        }));
    });
}

/// The windows' thread is in a call into the driver, `what`, till it's dropped.
pub(crate) struct Calling;

impl Drop for Calling {
    fn drop(&mut self) {
        *CALLING.lock().expect("nothing panics holding it") = None;
    }
}

/// The windows' thread is calling `what` into the driver, till what this gives is dropped. The browser's GPU has its
/// own watchdog, which loses the device.
pub(crate) fn calling(what: &'static str) -> Calling {
    #[cfg(not(target_arch = "wasm32"))]
    {
        static WATCHING: std::sync::Once = std::sync::Once::new();
        WATCHING.call_once(|| drop(std::thread::Builder::new().name("gpu-watchdog".into()).spawn(watch)));
        *CALLING.lock().expect("nothing panics holding it") = Some((what, Instant::now()));
    }
    let _ = what;
    Calling
}

#[cfg(not(target_arch = "wasm32"))]
fn watch() {
    use super::renderer::HANG;
    loop {
        std::thread::sleep(HANG / 8);
        let Some((what, since)) = *CALLING.lock().expect("nothing panics holding it") else { continue };
        if since.elapsed() >= HANG {
            return stop(Stopped::Gpu(format!("the GPU hung: {what} didn't return in {} s", HANG.as_secs())));
        }
    }
}
